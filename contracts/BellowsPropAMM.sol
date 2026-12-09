// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

import {IHooks} from "@uniswap/v4-core/src/interfaces/IHooks.sol";
import {IPoolManager} from "@uniswap/v4-core/src/interfaces/IPoolManager.sol";
import {IUnlockCallback} from "@uniswap/v4-core/src/interfaces/callback/IUnlockCallback.sol";
import {IERC20Minimal} from "@uniswap/v4-core/src/interfaces/external/IERC20Minimal.sol";
import {Hooks} from "@uniswap/v4-core/src/libraries/Hooks.sol";
import {FullMath} from "@uniswap/v4-core/src/libraries/FullMath.sol";
import {PoolKey} from "@uniswap/v4-core/src/types/PoolKey.sol";
import {PoolId} from "@uniswap/v4-core/src/types/PoolId.sol";
import {Currency} from "@uniswap/v4-core/src/types/Currency.sol";
import {BalanceDelta} from "@uniswap/v4-core/src/types/BalanceDelta.sol";
import {BeforeSwapDelta, toBeforeSwapDelta} from "@uniswap/v4-core/src/types/BeforeSwapDelta.sol";
import {ModifyLiquidityParams, SwapParams} from "@uniswap/v4-core/src/types/PoolOperation.sol";

/// @title Bellows prop AMM
/// @notice A Uniswap v4 hook that replaces the pool's curve with quotes from an operator.
/// The operator posts a mid price, a spread on each side and a size on each side; swaps fill
/// against that quote until its size runs out or it goes stale, then the operator posts again.
/// Inventory is held as ERC-6909 claims in the PoolManager, so a swap moves no tokens until the
/// swapper settles. Nobody else can add liquidity: the hook is the only maker in its pool.
///
/// Prices are currency1 raw units per currency0 raw unit, scaled by 2^96.
/// Sizes are in currency0 raw units: bid size is how much currency0 the hook will buy,
/// ask size is how much currency0 it will sell, until the next quote.
/// Rounding always favours the hook.
contract BellowsPropAMM is IHooks, IUnlockCallback {
    uint256 internal constant Q96 = 0x1000000000000000000000000;
    uint256 internal constant BPS = 10_000;
    /// @notice No side may be quoted wider than this.
    uint16 public constant MAX_SPREAD_BPS = 5_000;

    struct Quote {
        uint160 priceX96;
        uint32 updatedAt;
        uint16 bidBps;
        uint16 askBps;
    }

    struct Sizes {
        uint96 bidLeft;
        uint96 askLeft;
    }

    struct Limits {
        /// Seconds a quote stays tradable after it is posted.
        uint32 maxAge;
        /// The narrowest spread the operator may post on either side.
        uint16 minSpreadBps;
        /// How far one quote may move from the previous one while that one is still live. 0 turns it off.
        uint16 maxJumpBps;
        uint96 maxBidSize;
        uint96 maxAskSize;
    }

    IPoolManager public immutable poolManager;

    address public owner;
    address public pendingOwner;
    address public operator;
    bool public paused;

    PoolId public poolId;
    Currency public currency0;
    Currency public currency1;
    bool public initialized;

    Quote public quote;
    Sizes public sizes;
    Limits public limits;
    /// Every quote must sit inside this band; it catches decimal and feed errors.
    uint160 public minPriceX96;
    uint160 public maxPriceX96;

    event HookSwap(
        bytes32 indexed poolId,
        address indexed sender,
        int128 amount0,
        int128 amount1,
        uint128 hookLPfeeAmount0,
        uint128 hookLPfeeAmount1
    );
    event QuoteSet(uint160 priceX96, uint16 bidBps, uint16 askBps, uint96 bidSize, uint96 askSize);
    event QuoteCancelled();
    event LimitsSet(Limits limits, uint160 minPriceX96, uint160 maxPriceX96);
    event OperatorSet(address operator);
    event PausedSet(bool paused);
    event OwnershipTransferStarted(address indexed from, address indexed to);
    event OwnershipTransferred(address indexed from, address indexed to);
    event Deposited(Currency indexed currency, uint256 amount);
    event Withdrawn(Currency indexed currency, uint256 amount, address to);

    error NotPoolManager();
    error NotOwner();
    error NotOperator();
    error NotPendingOwner();
    error IsPaused();
    error StaleQuote();
    error SizeExceeded(uint256 wanted, uint256 left);
    error InsufficientInventory(uint256 wanted, uint256 held);
    error ZeroAmount();
    error AmountTooLarge();
    error PriceOutOfBand();
    error SpreadOutOfRange();
    error SizeOverLimit();
    error JumpTooLarge();
    error InvalidLimits();
    error InitializerNotOwner();
    error AlreadyInitialized();
    error NotInitialized();
    error WrongCurrency();
    error WrongValue();
    error ZeroAddress();
    error LiquidityNotAllowed();
    error HookNotImplemented();
    error TransferFailed();

    modifier onlyPoolManager() {
        if (msg.sender != address(poolManager)) revert NotPoolManager();
        _;
    }

    modifier onlyOwner() {
        if (msg.sender != owner) revert NotOwner();
        _;
    }

    modifier onlyOperator() {
        if (msg.sender != operator && msg.sender != owner) revert NotOperator();
        _;
    }

    constructor(IPoolManager _poolManager, address _owner, address _operator) {
        if (_owner == address(0)) revert ZeroAddress();
        poolManager = _poolManager;
        owner = _owner;
        operator = _operator;
        Hooks.validateHookPermissions(IHooks(address(this)), getHookPermissions());
        emit OwnershipTransferred(address(0), _owner);
        emit OperatorSet(_operator);
    }

    function getHookPermissions() public pure returns (Hooks.Permissions memory) {
        return Hooks.Permissions({
            beforeInitialize: true,
            afterInitialize: false,
            beforeAddLiquidity: true,
            afterAddLiquidity: false,
            beforeRemoveLiquidity: false,
            afterRemoveLiquidity: false,
            beforeSwap: true,
            afterSwap: false,
            beforeDonate: false,
            afterDonate: false,
            beforeSwapReturnDelta: true,
            afterSwapReturnDelta: false,
            afterAddLiquidityReturnDelta: false,
            afterRemoveLiquidityReturnDelta: false
        });
    }

    // ---------------------------------------------------------------- operator

    /// @notice Post a new quote. Sizes replace what was left of the previous quote.
    function setQuote(uint160 priceX96, uint16 bidBps, uint16 askBps, uint96 bidSize, uint96 askSize)
        external
        onlyOperator
    {
        Limits memory l = limits;
        if (priceX96 < minPriceX96 || priceX96 > maxPriceX96 || priceX96 == 0) revert PriceOutOfBand();
        if (bidBps < l.minSpreadBps || askBps < l.minSpreadBps || bidBps > MAX_SPREAD_BPS || askBps > MAX_SPREAD_BPS) {
            revert SpreadOutOfRange();
        }
        if (bidSize > l.maxBidSize || askSize > l.maxAskSize) revert SizeOverLimit();
        Quote memory prev = quote;
        if (l.maxJumpBps != 0 && prev.priceX96 != 0 && block.timestamp <= uint256(prev.updatedAt) + l.maxAge) {
            uint256 diff = priceX96 > prev.priceX96 ? priceX96 - prev.priceX96 : prev.priceX96 - priceX96;
            if (diff * BPS > uint256(prev.priceX96) * l.maxJumpBps) revert JumpTooLarge();
        }
        quote = Quote(priceX96, uint32(block.timestamp), bidBps, askBps);
        sizes = Sizes(bidSize, askSize);
        emit QuoteSet(priceX96, bidBps, askBps, bidSize, askSize);
    }

    /// @notice Stop filling the current quote without pausing the hook.
    function cancelQuote() external onlyOperator {
        delete sizes;
        emit QuoteCancelled();
    }

    /// @notice The operator or the owner can stop all swaps; only the owner can resume them.
    function pause() external onlyOperator {
        paused = true;
        emit PausedSet(true);
    }

    // ---------------------------------------------------------------- owner

    function unpause() external onlyOwner {
        paused = false;
        emit PausedSet(false);
    }

    function setLimits(Limits calldata l, uint160 _minPriceX96, uint160 _maxPriceX96) external onlyOwner {
        if (l.maxAge == 0 || l.minSpreadBps > MAX_SPREAD_BPS || _minPriceX96 == 0 || _minPriceX96 > _maxPriceX96) {
            revert InvalidLimits();
        }
        limits = l;
        minPriceX96 = _minPriceX96;
        maxPriceX96 = _maxPriceX96;
        emit LimitsSet(l, _minPriceX96, _maxPriceX96);
    }

    function setOperator(address _operator) external onlyOwner {
        operator = _operator;
        emit OperatorSet(_operator);
    }

    function transferOwnership(address to) external onlyOwner {
        pendingOwner = to;
        emit OwnershipTransferStarted(owner, to);
    }

    function acceptOwnership() external {
        if (msg.sender != pendingOwner) revert NotPendingOwner();
        emit OwnershipTransferred(owner, msg.sender);
        owner = msg.sender;
        pendingOwner = address(0);
    }

    /// @notice Add inventory. ERC-20s are pulled from the owner, who approves this contract first;
    /// the native coin is sent as the call's value.
    function deposit(Currency currency, uint256 amount) external payable onlyOwner {
        _checkCurrency(currency);
        if (amount == 0) revert ZeroAmount();
        if (msg.value != (currency.isAddressZero() ? amount : 0)) revert WrongValue();
        poolManager.unlock(abi.encode(true, currency, amount, msg.sender));
        emit Deposited(currency, amount);
    }

    /// @notice Take inventory out to any address.
    function withdraw(Currency currency, uint256 amount, address to) external onlyOwner {
        _checkCurrency(currency);
        if (amount == 0) revert ZeroAmount();
        if (to == address(0)) revert ZeroAddress();
        uint256 held = poolManager.balanceOf(address(this), currency.toId());
        if (held < amount) revert InsufficientInventory(amount, held);
        poolManager.unlock(abi.encode(false, currency, amount, to));
        emit Withdrawn(currency, amount, to);
    }

    /// @notice Recover tokens sent straight to this contract (inventory lives in the PoolManager).
    function sweep(Currency currency, address to, uint256 amount) external onlyOwner {
        if (to == address(0)) revert ZeroAddress();
        currency.transfer(to, amount);
    }

    function unlockCallback(bytes calldata data) external onlyPoolManager returns (bytes memory) {
        (bool isDeposit, Currency currency, uint256 amount, address who) =
            abi.decode(data, (bool, Currency, uint256, address));
        if (isDeposit) {
            if (currency.isAddressZero()) {
                poolManager.settle{value: amount}();
            } else {
                poolManager.sync(currency);
                _transferFrom(Currency.unwrap(currency), who, address(poolManager), amount);
                poolManager.settle();
            }
            poolManager.mint(address(this), currency.toId(), amount);
        } else {
            poolManager.burn(address(this), currency.toId(), amount);
            poolManager.take(currency, who, amount);
        }
        return "";
    }

    // ---------------------------------------------------------------- views

    /// @notice Held inventory of each currency, in raw units.
    function inventory() external view returns (uint256 amount0, uint256 amount1) {
        amount0 = poolManager.balanceOf(address(this), currency0.toId());
        amount1 = poolManager.balanceOf(address(this), currency1.toId());
    }

    /// @notice What a swap would pay right now; reverts with the same error the swap would.
    function quoteSwap(bool zeroForOne, int256 amountSpecified) external view returns (uint256 amountIn, uint256 amountOut) {
        if (!initialized) revert NotInitialized();
        (amountIn, amountOut,) = _fill(zeroForOne, amountSpecified);
        Currency out = zeroForOne ? currency1 : currency0;
        uint256 held = poolManager.balanceOf(address(this), out.toId());
        if (held < amountOut) revert InsufficientInventory(amountOut, held);
    }

    // ---------------------------------------------------------------- hooks

    function beforeInitialize(address sender, PoolKey calldata key, uint160)
        external
        onlyPoolManager
        returns (bytes4)
    {
        if (sender != owner) revert InitializerNotOwner();
        if (initialized) revert AlreadyInitialized();
        initialized = true;
        poolId = key.toId();
        currency0 = key.currency0;
        currency1 = key.currency1;
        return IHooks.beforeInitialize.selector;
    }

    function beforeAddLiquidity(address, PoolKey calldata, ModifyLiquidityParams calldata, bytes calldata)
        external
        view
        onlyPoolManager
        returns (bytes4)
    {
        revert LiquidityNotAllowed();
    }

    function beforeSwap(address sender, PoolKey calldata key, SwapParams calldata params, bytes calldata)
        external
        onlyPoolManager
        returns (bytes4, BeforeSwapDelta, uint24)
    {
        (uint256 amountIn, uint256 amountOut, Sizes memory left) = _fill(params.zeroForOne, params.amountSpecified);
        sizes = left;
        _exchange(key, params.zeroForOne, amountIn, amountOut);

        int128 inD = int128(int256(amountIn));
        int128 outD = int128(int256(amountOut));
        if (params.zeroForOne) emit HookSwap(PoolId.unwrap(poolId), sender, inD, -outD, 0, 0);
        else emit HookSwap(PoolId.unwrap(poolId), sender, -outD, inD, 0, 0);
        BeforeSwapDelta delta =
            params.amountSpecified < 0 ? toBeforeSwapDelta(inD, -outD) : toBeforeSwapDelta(-outD, inD);
        return (IHooks.beforeSwap.selector, delta, 0);
    }

    /// @dev The swapper owes amountIn and is owed amountOut. The hook takes the input as claims and
    /// pays the output by burning claims, which leaves its own deltas at zero.
    function _exchange(PoolKey calldata key, bool zeroForOne, uint256 amountIn, uint256 amountOut) internal {
        (Currency cIn, Currency cOut) = zeroForOne ? (key.currency0, key.currency1) : (key.currency1, key.currency0);
        uint256 held = poolManager.balanceOf(address(this), cOut.toId());
        if (held < amountOut) revert InsufficientInventory(amountOut, held);
        poolManager.mint(address(this), cIn.toId(), amountIn);
        poolManager.burn(address(this), cOut.toId(), amountOut);
    }

    // ---------------------------------------------------------------- internals

    /// @dev Prices a swap against the live quote and returns the sizes left after it.
    function _fill(bool zeroForOne, int256 amountSpecified)
        internal
        view
        returns (uint256 amountIn, uint256 amountOut, Sizes memory left)
    {
        if (paused) revert IsPaused();
        Quote memory q = quote;
        if (q.priceX96 == 0 || block.timestamp > uint256(q.updatedAt) + limits.maxAge) revert StaleQuote();
        if (amountSpecified == 0) revert ZeroAmount();
        bool exactIn = amountSpecified < 0;
        uint256 specified = exactIn ? uint256(-amountSpecified) : uint256(amountSpecified);
        if (specified > uint256(uint128(type(int128).max))) revert AmountTooLarge();
        left = sizes;

        if (zeroForOne) {
            // The swapper sells currency0 to the hook at the bid.
            uint256 bidX96 = FullMath.mulDiv(q.priceX96, BPS - q.bidBps, BPS);
            if (exactIn) {
                amountIn = specified;
                amountOut = FullMath.mulDiv(amountIn, bidX96, Q96);
            } else {
                amountOut = specified;
                amountIn = FullMath.mulDivRoundingUp(amountOut, Q96, bidX96);
            }
            if (amountIn > left.bidLeft) revert SizeExceeded(amountIn, left.bidLeft);
            left.bidLeft -= uint96(amountIn);
        } else {
            // The swapper buys currency0 from the hook at the ask.
            uint256 askX96 = FullMath.mulDivRoundingUp(q.priceX96, BPS + q.askBps, BPS);
            if (exactIn) {
                amountIn = specified;
                amountOut = FullMath.mulDiv(amountIn, Q96, askX96);
            } else {
                amountOut = specified;
                amountIn = FullMath.mulDivRoundingUp(amountOut, askX96, Q96);
            }
            if (amountOut > left.askLeft) revert SizeExceeded(amountOut, left.askLeft);
            left.askLeft -= uint96(amountOut);
        }
        if (amountIn == 0 || amountOut == 0) revert ZeroAmount();
        if (amountIn > uint256(uint128(type(int128).max)) || amountOut > uint256(uint128(type(int128).max))) {
            revert AmountTooLarge();
        }
    }

    function _checkCurrency(Currency currency) internal view {
        if (!initialized) revert NotInitialized();
        if (!(currency == currency0 || currency == currency1)) revert WrongCurrency();
    }

    function _transferFrom(address token, address from, address to, uint256 amount) internal {
        (bool ok, bytes memory ret) = token.call(abi.encodeCall(IERC20Minimal.transferFrom, (from, to, amount)));
        if (!ok || (ret.length != 0 && !abi.decode(ret, (bool)))) revert TransferFailed();
    }

    // ---------------------------------------------------------------- unused hooks

    function afterInitialize(address, PoolKey calldata, uint160, int24) external pure returns (bytes4) {
        revert HookNotImplemented();
    }

    function afterAddLiquidity(
        address,
        PoolKey calldata,
        ModifyLiquidityParams calldata,
        BalanceDelta,
        BalanceDelta,
        bytes calldata
    ) external pure returns (bytes4, BalanceDelta) {
        revert HookNotImplemented();
    }

    function beforeRemoveLiquidity(address, PoolKey calldata, ModifyLiquidityParams calldata, bytes calldata)
        external
        pure
        returns (bytes4)
    {
        revert HookNotImplemented();
    }

    function afterRemoveLiquidity(
        address,
        PoolKey calldata,
        ModifyLiquidityParams calldata,
        BalanceDelta,
        BalanceDelta,
        bytes calldata
    ) external pure returns (bytes4, BalanceDelta) {
        revert HookNotImplemented();
    }

    function afterSwap(address, PoolKey calldata, SwapParams calldata, BalanceDelta, bytes calldata)
        external
        pure
        returns (bytes4, int128)
    {
        revert HookNotImplemented();
    }

    function beforeDonate(address, PoolKey calldata, uint256, uint256, bytes calldata)
        external
        pure
        returns (bytes4)
    {
        revert HookNotImplemented();
    }

    function afterDonate(address, PoolKey calldata, uint256, uint256, bytes calldata)
        external
        pure
        returns (bytes4)
    {
        revert HookNotImplemented();
    }
}
