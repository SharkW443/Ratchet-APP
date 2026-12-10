// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

import {IHooks} from "@uniswap/v4-core/src/interfaces/IHooks.sol";
import {IPoolManager} from "@uniswap/v4-core/src/interfaces/IPoolManager.sol";
import {IUnlockCallback} from "@uniswap/v4-core/src/interfaces/callback/IUnlockCallback.sol";
import {IERC20Minimal} from "@uniswap/v4-core/src/interfaces/external/IERC20Minimal.sol";
import {Hooks} from "@uniswap/v4-core/src/libraries/Hooks.sol";
import {TickMath} from "@uniswap/v4-core/src/libraries/TickMath.sol";
import {FullMath} from "@uniswap/v4-core/src/libraries/FullMath.sol";
import {SafeCast} from "@uniswap/v4-core/src/libraries/SafeCast.sol";
import {PoolKey} from "@uniswap/v4-core/src/types/PoolKey.sol";
import {PoolId, PoolIdLibrary} from "@uniswap/v4-core/src/types/PoolId.sol";
import {Currency, CurrencyLibrary} from "@uniswap/v4-core/src/types/Currency.sol";
import {BalanceDelta, BalanceDeltaLibrary} from "@uniswap/v4-core/src/types/BalanceDelta.sol";
import {BeforeSwapDelta, BeforeSwapDeltaLibrary, toBeforeSwapDelta} from "@uniswap/v4-core/src/types/BeforeSwapDelta.sol";
import {ModifyLiquidityParams, SwapParams} from "@uniswap/v4-core/src/types/PoolOperation.sol";

interface IIndexLauncher {
    function onTransfer(address from, address to, uint256 amount) external;
}

/// @title Bellows index token
/// @notice A plain ERC-20 with a fixed supply, minted once to the launcher, with no owner, no mint and
/// no upgrade. Every transfer is reported to the launcher, which keeps the holders' fee shares.
contract BellowsIndexToken {
    string public name;
    string public symbol;
    uint8 public constant decimals = 18;
    uint256 public immutable totalSupply;
    address public immutable launcher;

    mapping(address => uint256) public balanceOf;
    mapping(address => mapping(address => uint256)) public allowance;

    event Transfer(address indexed from, address indexed to, uint256 value);
    event Approval(address indexed owner, address indexed spender, uint256 value);

    error InsufficientBalance();
    error InsufficientAllowance();
    error ZeroAddress();

    constructor(string memory name_, string memory symbol_, address launcher_, uint256 supply) {
        name = name_;
        symbol = symbol_;
        launcher = launcher_;
        totalSupply = supply;
        balanceOf[launcher_] = supply;
        emit Transfer(address(0), launcher_, supply);
    }

    function transfer(address to, uint256 value) external returns (bool) {
        _move(msg.sender, to, value);
        return true;
    }

    function transferFrom(address from, address to, uint256 value) external returns (bool) {
        uint256 allowed = allowance[from][msg.sender];
        if (allowed != type(uint256).max) {
            if (allowed < value) revert InsufficientAllowance();
            unchecked {
                allowance[from][msg.sender] = allowed - value;
            }
        }
        _move(from, to, value);
        return true;
    }

    function approve(address spender, uint256 value) external returns (bool) {
        allowance[msg.sender][spender] = value;
        emit Approval(msg.sender, spender, value);
        return true;
    }

    function _move(address from, address to, uint256 value) internal {
        if (to == address(0)) revert ZeroAddress();
        uint256 held = balanceOf[from];
        if (held < value) revert InsufficientBalance();
        unchecked {
            balanceOf[from] = held - value;
            balanceOf[to] += value;
        }
        emit Transfer(from, to, value);
        if (value != 0 && from != to) IIndexLauncher(launcher).onTransfer(from, to, value);
    }
}

/// @title Bellows index token factory
/// @notice Deploys index tokens for the launcher. Anyone may call it, but a token only counts as an
/// index once the launcher that made it registers it, and each caller's salts are its own.
contract BellowsIndexTokenFactory {
    function create(string calldata name, string calldata symbol, uint256 supply, bytes32 salt)
        external
        returns (address)
    {
        bytes32 s = keccak256(abi.encode(msg.sender, salt));
        return address(new BellowsIndexToken{salt: s}(name, symbol, msg.sender, supply));
    }
}

interface IIndexTokenFactory {
    function create(string calldata name, string calldata symbol, uint256 supply, bytes32 salt) external returns (address);
}

/// @title Bellows index launcher
/// @notice Launches indexes: one token with a fixed supply that trades against two to five assets at
/// once, one Uniswap v4 pool per asset. The supply is split across the pools by weight as
/// single-sided liquidity starting at the launch price, and that liquidity is locked for good: no
/// function here can remove it. This contract is also the pools' hook. It charges a fee on every
/// trade, in the pool's asset, and splits it between the protocol, the index's holders and its
/// creator. Fees are held as Uniswap claims until claimed.
/// @dev The owner can pause new launches, review assets, set the creation fee, the treasury and the
/// fee terms for future launches. Nothing the owner does reaches a launched index: its fee, split,
/// creator and liquidity are written once at launch.
contract BellowsIndexLauncher is IHooks, IUnlockCallback {
    using PoolIdLibrary for PoolKey;
    using CurrencyLibrary for Currency;
    using BalanceDeltaLibrary for BalanceDelta;

    // ---------------------------------------------------------------- constants

    uint256 public constant SUPPLY = 1_000_000_000e18;
    int24 public constant TICK_SPACING = 10;
    uint256 public constant MAX_ASSETS = 5;
    uint256 public constant MIN_WEIGHT_BPS = 500;
    uint256 public constant MAX_FEE_BPS = 200;
    uint256 public constant MAX_PROTOCOL_BPS = 5_000;
    uint256 internal constant BPS = 10_000;
    /// @dev Scale of the per-token fee accumulators.
    uint256 internal constant MAG = 1 << 112;
    /// @dev Holder shares accrue only once at least 0.1% of the supply is held outside the pools;
    /// before that they go to the creator. A few dust tokens bought right after launch would
    /// otherwise take the whole holder share of every early trade.
    uint256 internal constant MIN_ELIGIBLE = SUPPLY / 1000;
    address internal constant DEAD = 0x000000000000000000000000000000000000dEaD;

    uint8 internal constant ACTION_LAUNCH = 1;
    uint8 internal constant ACTION_PAY = 2;

    // ---------------------------------------------------------------- state

    IPoolManager public immutable poolManager;
    IIndexTokenFactory public immutable tokenFactory;

    address public owner;
    address public pendingOwner;
    address public treasury;
    uint16 public feeBps;
    uint16 public protocolBps;
    uint256 public creationFee;
    bool public launchesPaused;
    mapping(address => bool) public assetAllowed;

    struct Index {
        address token;
        address creator;
        uint16 feeBps;
        uint16 protocolBps;
        uint16 holdersBps;
        uint8 n;
        uint256 eligibleSupply;
        address[5] assets;
    }

    struct Pot {
        uint256 perShare;
        uint256 carry;
        /// Holder share of sell fees, shared out from the next second on, once the seller's tokens
        /// have left: a hook cannot tell who sells, and the tokens sold only move at settlement,
        /// later in the same transaction. Time, not the block number: on Arbitrum chains that is
        /// the L1 block.
        uint128 pending;
        uint64 pendingAt;
    }

    struct LaunchParams {
        string name;
        string symbol;
        /// Free text for the index page (description, image link). Emitted, not stored.
        string meta;
        /// Receives the creator's share of the fees.
        address creator;
        /// Holders' part of the fee left after the protocol's share; the creator gets the rest.
        uint16 holdersBps;
        address[] assets;
        uint16[] weightsBps;
        /// Launch price of the token in each asset, as a tick: 1.0001^tick asset units (raw) per
        /// token unit (raw). It is rounded up to the tick spacing, in the token's favour.
        int24[] startTicks;
        /// Optional first buy in each pool, paid by the caller, and the least tokens it must give.
        uint256[] buyAmounts;
        uint256[] minTokensOut;
    }

    struct Payment {
        address asset;
        address to;
        uint256 amount;
    }

    uint256 public indexCount;
    mapping(uint256 => Index) internal _indexes;
    mapping(uint256 => Pot[5]) internal _pots;
    mapping(uint256 => mapping(uint256 => mapping(address => int256))) internal _corrections;
    mapping(uint256 => mapping(uint256 => mapping(address => uint256))) public withdrawn;
    mapping(uint256 => uint256[5]) internal _creatorOwed;
    mapping(address => uint256) public protocolOwed;
    /// index id + 1, by token
    mapping(address => uint256) public indexOfToken;
    /// (index id + 1) << 8 | pool number, by pool id
    mapping(bytes32 => uint256) internal _poolSlot;

    bool internal _locked;

    // ---------------------------------------------------------------- events and errors

    event Launched(
        uint256 indexed id,
        address indexed token,
        address indexed creator,
        string name,
        string symbol,
        address[] assets,
        uint16[] weightsBps,
        bytes32[] poolIds
    );
    event LaunchTerms(uint256 indexed id, uint16 feeBps, uint16 protocolBps, uint16 holdersBps, string meta);
    event Fees(uint256 indexed id, uint256 k, uint256 total, uint256 holders, uint256 creator, uint256 protocol);
    /// A deferred holder share that went to the creator, because too little was held when it was shared out.
    event HolderShareToCreator(uint256 indexed id, uint256 k, uint256 amount);
    event HoldersClaimed(uint256 indexed id, address indexed account, uint256[] amounts);
    event CreatorPaid(uint256 indexed id, address indexed creator, uint256[] amounts);
    event ProtocolPaid(address indexed asset, address indexed treasury, uint256 amount);
    event AssetReviewed(address indexed asset, bool allowed);
    event TermsSet(uint16 feeBps, uint16 protocolBps, uint256 creationFee);
    event TreasurySet(address treasury);
    event LaunchesPaused(bool paused);
    event OwnershipTransferStarted(address indexed from, address indexed to);
    event OwnershipTransferred(address indexed from, address indexed to);

    error NotPoolManager();
    error NotOwner();
    error NotToken();
    error Reentrant();
    error Paused();
    error AssetCount();
    error LengthMismatch();
    error BadName();
    error MetaTooLong();
    error BadShare();
    error DuplicateAsset();
    error WeightTooSmall();
    error StartOutOfRange();
    error WeightsNotFull();
    error AmountTooLarge();
    error NoSuchPool();
    error BadTerms();
    error AssetNotAllowed(address asset);
    error WrongValue(uint256 expected, uint256 got);
    error BuyTooSmall(uint256 k, uint256 got, uint256 min);
    error BuyNotFilled(uint256 k);
    error LiquidityTooLarge(uint256 k);
    error NotLauncher();
    error LiquidityLocked();
    error PartialFill();
    error HookNotImplemented();
    error TransferFailed();
    error ZeroAddress();

    modifier onlyPoolManager() {
        if (msg.sender != address(poolManager)) revert NotPoolManager();
        _;
    }

    modifier onlyOwner() {
        if (msg.sender != owner) revert NotOwner();
        _;
    }

    modifier nonReentrant() {
        if (_locked) revert Reentrant();
        _locked = true;
        _;
        _locked = false;
    }

    constructor(IPoolManager poolManager_, IIndexTokenFactory tokenFactory_, address owner_, address treasury_) {
        if (owner_ == address(0) || treasury_ == address(0)) revert ZeroAddress();
        poolManager = poolManager_;
        tokenFactory = tokenFactory_;
        owner = owner_;
        treasury = treasury_;
        feeBps = 100;
        protocolBps = 3_000;
        Hooks.validateHookPermissions(IHooks(address(this)), getHookPermissions());
        emit OwnershipTransferred(address(0), owner_);
        emit TreasurySet(treasury_);
        emit TermsSet(100, 3_000, 0);
    }

    function getHookPermissions() public pure returns (Hooks.Permissions memory) {
        return Hooks.Permissions({
            beforeInitialize: true,
            afterInitialize: false,
            beforeAddLiquidity: true,
            afterAddLiquidity: false,
            beforeRemoveLiquidity: true,
            afterRemoveLiquidity: false,
            beforeSwap: true,
            afterSwap: true,
            beforeDonate: false,
            afterDonate: false,
            beforeSwapReturnDelta: true,
            afterSwapReturnDelta: true,
            afterAddLiquidityReturnDelta: false,
            afterRemoveLiquidityReturnDelta: false
        });
    }

    receive() external payable {
        // native coin arrives from the PoolManager when claims are paid out in it
        if (msg.sender != address(poolManager)) revert TransferFailed();
    }

    // ---------------------------------------------------------------- launch

    /// @notice Launches an index. Send the creation fee plus any native first buy as value, and
    /// approve this contract for any ERC-20 first buy.
    function launch(LaunchParams calldata p) external payable nonReentrant returns (uint256 id, address token) {
        if (launchesPaused) revert Paused();
        uint256 n = p.assets.length;
        _check(p, n);

        uint256 nativeBuy;
        for (uint256 k; k < n; k++) {
            uint256 amt = p.buyAmounts.length == 0 ? 0 : p.buyAmounts[k];
            if (amt == 0) continue;
            if (p.assets[k] == address(0)) nativeBuy = amt;
            else _pull(p.assets[k], msg.sender, amt);
        }
        if (msg.value != creationFee + nativeBuy) revert WrongValue(creationFee + nativeBuy, msg.value);

        id = indexCount++;
        token = tokenFactory.create(p.name, p.symbol, SUPPLY, keccak256(abi.encode(id, msg.sender)));
        if (BellowsIndexToken(token).balanceOf(address(this)) != SUPPLY) revert TransferFailed();
        indexOfToken[token] = id + 1;
        Index storage ix = _indexes[id];
        ix.token = token;
        ix.creator = p.creator;
        ix.feeBps = feeBps;
        ix.protocolBps = protocolBps;
        ix.holdersBps = p.holdersBps;
        ix.n = uint8(n);
        for (uint256 k; k < n; k++) ix.assets[k] = p.assets[k];

        bytes memory out = poolManager.unlock(abi.encode(ACTION_LAUNCH, id, p));
        (bytes32[] memory poolIds, uint256 bought) = abi.decode(out, (bytes32[], uint256));
        if (bought > 0) _sendToken(token, msg.sender, bought);

        if (creationFee > 0) _sendNative(treasury, creationFee);
        _announce(id, p, poolIds);
    }

    function _announce(uint256 id, LaunchParams calldata p, bytes32[] memory poolIds) internal {
        Index storage ix = _indexes[id];
        emit Launched(id, ix.token, p.creator, p.name, p.symbol, p.assets, p.weightsBps, poolIds);
        emit LaunchTerms(id, ix.feeBps, ix.protocolBps, p.holdersBps, p.meta);
    }

    function _check(LaunchParams calldata p, uint256 n) internal view {
        if (n < 2 || n > MAX_ASSETS) revert AssetCount();
        if (p.weightsBps.length != n || p.startTicks.length != n) revert LengthMismatch();
        if (p.buyAmounts.length != p.minTokensOut.length || (p.buyAmounts.length != 0 && p.buyAmounts.length != n)) {
            revert LengthMismatch();
        }
        uint256 nameLen = bytes(p.name).length;
        uint256 symLen = bytes(p.symbol).length;
        if (nameLen == 0 || nameLen > 40 || symLen == 0 || symLen > 12) revert BadName();
        if (bytes(p.meta).length > 2_000) revert MetaTooLong();
        if (p.creator == address(0)) revert ZeroAddress();
        if (p.holdersBps > BPS) revert BadShare();
        uint256 total;
        for (uint256 k; k < n; k++) {
            address a = p.assets[k];
            if (!assetAllowed[a]) revert AssetNotAllowed(a);
            for (uint256 j; j < k; j++) if (p.assets[j] == a) revert DuplicateAsset();
            if (p.weightsBps[k] < MIN_WEIGHT_BPS) revert WeightTooSmall();
            total += p.weightsBps[k];
            int24 t = p.startTicks[k];
            if (t <= TickMath.minUsableTick(TICK_SPACING) + TICK_SPACING || t >= TickMath.maxUsableTick(TICK_SPACING) - TICK_SPACING) {
                revert StartOutOfRange();
            }
        }
        if (total != BPS) revert WeightsNotFull();
    }

    function _launchPools(uint256 id, LaunchParams memory p) internal returns (bytes memory) {
        uint256 n = p.assets.length;
        bytes32[] memory poolIds = new bytes32[](n);
        // [0] tokens owed to the pools for liquidity, [1] tokens the first buys took out of them
        uint256[2] memory acc;
        for (uint256 k; k < n; k++) {
            (bytes32 pid, uint256 o, uint256 b) = _openPool(id, k, p, _share(p, k));
            poolIds[k] = pid;
            acc[0] += o;
            acc[1] += b;
        }
        // the buys' tokens stay here and the pools get the rest of what they are owed
        _settle(_indexes[id].token, acc[0] - acc[1]);
        return abi.encode(poolIds, acc[1]);
    }

    /// @dev Pool k's share of the supply, by weight; the last pool takes what rounding left.
    function _share(LaunchParams memory p, uint256 k) internal pure returns (uint256) {
        if (k < p.assets.length - 1) return FullMath.mulDiv(SUPPLY, p.weightsBps[k], BPS);
        uint256 used;
        for (uint256 j; j < k; j++) used += FullMath.mulDiv(SUPPLY, p.weightsBps[j], BPS);
        return SUPPLY - used;
    }

    /// @dev Opens pool k: initializes it at the launch price, adds the token's share of the supply
    /// as single-sided liquidity, and makes the first buy if there is one.
    function _openPool(uint256 id, uint256 k, LaunchParams memory p, uint256 amount)
        internal
        returns (bytes32 pid, uint256 owed, uint256 bought)
    {
        address token = _indexes[id].token;
        bool tokenIs0 = token < p.assets[k];
        PoolKey memory key = _keyFor(token, p.assets[k]);
        pid = PoolId.unwrap(key.toId());
        _poolSlot[pid] = ((id + 1) << 8) | k;
        owed = _addLiquidity(key, k, p.startTicks[k], tokenIs0, amount);
        if (p.buyAmounts.length != 0 && p.buyAmounts[k] > 0) {
            bought = _firstBuy(id, key, tokenIs0, k, p.buyAmounts[k], p.minTokensOut[k]);
        }
    }

    function _keyFor(address token, address asset) internal view returns (PoolKey memory) {
        bool tokenIs0 = token < asset;
        return PoolKey({
            currency0: Currency.wrap(tokenIs0 ? token : asset),
            currency1: Currency.wrap(tokenIs0 ? asset : token),
            fee: 0,
            tickSpacing: TICK_SPACING,
            hooks: IHooks(address(this))
        });
    }

    function _addLiquidity(PoolKey memory key, uint256 k, int24 start, bool tokenIs0, uint256 amount)
        internal
        returns (uint256 owed)
    {
        // the pool's price is currency1 per currency0: the asset per token when the token is currency0
        (int24 lower, int24 upper, int24 at) = _range(tokenIs0 ? start : -start, tokenIs0);
        poolManager.initialize(key, TickMath.getSqrtPriceAtTick(at));
        uint256 liquidity = _liquidityFor(amount, lower, upper, tokenIs0);
        if (liquidity == 0 || liquidity > uint256(uint128(type(int128).max))) revert LiquidityTooLarge(k);
        (BalanceDelta added,) = poolManager.modifyLiquidity(
            key, ModifyLiquidityParams({tickLower: lower, tickUpper: upper, liquidityDelta: int256(liquidity), salt: 0}), ""
        );
        owed = uint256(-int256(tokenIs0 ? added.amount0() : added.amount1()));
    }

    /// @dev The first buy at launch. Uniswap does not call a hook on its own swaps, so the fee is
    /// taken here the same way the hook takes it on everyone else's.
    function _firstBuy(uint256 id, PoolKey memory key, bool tokenIs0, uint256 k, uint256 buy, uint256 minOut)
        internal
        returns (uint256 got)
    {
        Index storage ix = _indexes[id];
        uint256 fee = (buy * ix.feeBps) / BPS;
        BalanceDelta d = poolManager.swap(
            key,
            SwapParams({
                zeroForOne: !tokenIs0,
                amountSpecified: -int256(buy - fee),
                sqrtPriceLimitX96: tokenIs0 ? TickMath.MAX_SQRT_PRICE - 1 : TickMath.MIN_SQRT_PRICE + 1
            }),
            ""
        );
        got = uint256(int256(tokenIs0 ? d.amount0() : d.amount1()));
        uint256 paid = uint256(-int256(tokenIs0 ? d.amount1() : d.amount0()));
        if (paid != buy - fee) revert BuyNotFilled(k);
        if (got < minOut) revert BuyTooSmall(k, got, minOut);
        if (fee > 0) _collect(id, k, ix, fee, false);
        _settle(ix.assets[k], buy);
    }

    function _range(int24 start, bool tokenIs0) internal pure returns (int24 lower, int24 upper, int24 at) {
        if (tokenIs0) {
            // the token is currency0: buying it raises the price, so the range runs upward from the start
            at = _roundUp(start);
            lower = at;
            upper = TickMath.maxUsableTick(TICK_SPACING);
        } else {
            // the token is currency1: buying it lowers the price, so the range runs downward from the start
            at = _roundDown(start);
            lower = TickMath.minUsableTick(TICK_SPACING);
            upper = at;
        }
    }

    function _roundDown(int24 t) internal pure returns (int24) {
        int24 r = t % TICK_SPACING;
        return r < 0 ? t - r - TICK_SPACING : t - r;
    }

    function _roundUp(int24 t) internal pure returns (int24) {
        int24 d = _roundDown(t);
        return d == t ? t : d + TICK_SPACING;
    }

    /// @dev Liquidity that holds `amount` of the token over [lower, upper] when the price sits at
    /// the token's end of the range.
    function _liquidityFor(uint256 amount, int24 lower, int24 upper, bool tokenIs0) internal pure returns (uint256) {
        uint256 sa = TickMath.getSqrtPriceAtTick(lower);
        uint256 sb = TickMath.getSqrtPriceAtTick(upper);
        if (tokenIs0) return FullMath.mulDiv(FullMath.mulDiv(amount, sa, 1 << 96), sb, sb - sa);
        return FullMath.mulDiv(amount, 1 << 96, sb - sa);
    }

    // ---------------------------------------------------------------- fees

    function beforeSwap(address, PoolKey calldata key, SwapParams calldata params, bytes calldata)
        external
        onlyPoolManager
        returns (bytes4, BeforeSwapDelta, uint24)
    {
        (uint256 id, uint256 k, Index storage ix) = _pool(key);
        bool exactIn = params.amountSpecified < 0;
        // the specified currency is currency0 when exact-in sells currency0 or exact-out buys it
        bool specifiedIs0 = exactIn == params.zeroForOne;
        bool assetIs0 = Currency.unwrap(key.currency0) == ix.assets[k];
        if (specifiedIs0 != assetIs0) return (IHooks.beforeSwap.selector, BeforeSwapDeltaLibrary.ZERO_DELTA, 0);
        uint256 amount = exactIn ? uint256(-params.amountSpecified) : uint256(params.amountSpecified);
        if (amount > uint256(uint128(type(int128).max))) revert AmountTooLarge();
        uint256 fee = (amount * ix.feeBps) / BPS;
        if (fee == 0) return (IHooks.beforeSwap.selector, BeforeSwapDeltaLibrary.ZERO_DELTA, 0);
        // the asset is the amount fixed: paid in on exact-in (a buy), taken out on exact-out (a sell)
        _collect(id, k, ix, fee, !exactIn);
        // the hook takes the fee out of the specified amount: less goes in, or more comes out
        return (IHooks.beforeSwap.selector, toBeforeSwapDelta(int128(int256(fee)), 0), 0);
    }

    function afterSwap(address, PoolKey calldata key, SwapParams calldata params, BalanceDelta delta, bytes calldata)
        external
        onlyPoolManager
        returns (bytes4, int128)
    {
        (uint256 id, uint256 k, Index storage ix) = _pool(key);
        bool exactIn = params.amountSpecified < 0;
        bool specifiedIs0 = exactIn == params.zeroForOne;
        bool assetIs0 = Currency.unwrap(key.currency0) == ix.assets[k];
        int128 a = assetIs0 ? delta.amount0() : delta.amount1();
        if (specifiedIs0 == assetIs0) {
            // the fee was taken before the swap, on the whole amount asked: the swap must fill it all
            uint256 asked = exactIn ? uint256(-params.amountSpecified) : uint256(params.amountSpecified);
            uint256 fee = (asked * ix.feeBps) / BPS;
            int256 want = exactIn ? -int256(asked - fee) : int256(asked + fee);
            if (fee != 0 && int256(a) != want) revert PartialFill();
            return (IHooks.afterSwap.selector, 0);
        }
        // the asset is the unspecified side: the fee comes off what the trader receives, or on top
        // of what the trader pays
        uint256 amount = uint256(int256(a < 0 ? -a : a));
        uint256 fee = (amount * ix.feeBps) / BPS;
        if (fee == 0) return (IHooks.afterSwap.selector, 0);
        // the asset is the other side: taken out on exact-in (a sell), paid in on exact-out (a buy)
        _collect(id, k, ix, fee, exactIn);
        return (IHooks.afterSwap.selector, int128(int256(fee)));
    }

    function _pool(PoolKey calldata key) internal view returns (uint256 id, uint256 k, Index storage ix) {
        uint256 slot = _poolSlot[PoolId.unwrap(key.toId())];
        if (slot == 0) revert NotLauncher();
        id = (slot >> 8) - 1;
        k = slot & 0xff;
        ix = _indexes[id];
    }

    /// @dev Takes the fee as Uniswap claims, which settles the hook's side of the swap, and books it.
    /// On a sell the holders' part waits for a later second (see Pot), so the seller, still holding
    /// the tokens it sells until settlement, gets no share of its own fee.
    function _collect(uint256 id, uint256 k, Index storage ix, uint256 fee, bool sell) internal {
        _release(id, k, ix);
        address asset = ix.assets[k];
        poolManager.mint(address(this), Currency.wrap(asset).toId(), fee);
        uint256 protocol = (fee * ix.protocolBps) / BPS;
        uint256 rest = fee - protocol;
        uint256 holders = (rest * ix.holdersBps) / BPS;
        uint256 creator = rest - holders;
        uint256 eligible = ix.eligibleSupply;
        if (holders > 0) {
            if (eligible < MIN_ELIGIBLE) {
                creator += holders;
                holders = 0;
            } else if (sell) {
                Pot storage pot = _pots[id][k];
                pot.pending = SafeCast.toUint128(pot.pending + holders);
                pot.pendingAt = uint64(block.timestamp);
            } else {
                _share(_pots[id][k], holders, eligible);
            }
        }
        if (creator > 0) _creatorOwed[id][k] += creator;
        if (protocol > 0) protocolOwed[asset] += protocol;
        emit Fees(id, k, fee, holders, creator, protocol);
    }

    function _share(Pot storage pot, uint256 amount, uint256 eligible) internal {
        uint256 num = amount * MAG + pot.carry;
        pot.perShare += num / eligible;
        pot.carry = num % eligible;
    }

    /// @dev Shares out a pot's deferred sell fees once their second has passed, among the holders
    /// at that time; to the creator if too little is held by then.
    function _release(uint256 id, uint256 k, Index storage ix) internal {
        Pot storage pot = _pots[id][k];
        uint256 amount = pot.pending;
        if (amount == 0 || block.timestamp <= pot.pendingAt) return;
        pot.pending = 0;
        uint256 eligible = ix.eligibleSupply;
        if (eligible < MIN_ELIGIBLE) {
            _creatorOwed[id][k] += amount;
            emit HolderShareToCreator(id, k, amount);
        } else {
            _share(pot, amount, eligible);
        }
    }

    /// @dev What _release would add to the fee per token now.
    function _releasable(Pot storage pot, uint256 eligible) internal view returns (uint256) {
        if (pot.pending == 0 || block.timestamp <= pot.pendingAt || eligible < MIN_ELIGIBLE) return 0;
        return (uint256(pot.pending) * MAG + pot.carry) / eligible;
    }

    // ---------------------------------------------------------------- holders

    /// @notice Called by an index token on every transfer, to keep each holder's fee share.
    function onTransfer(address from, address to, uint256 amount) external {
        uint256 tid = indexOfToken[msg.sender];
        if (tid == 0) revert NotToken();
        uint256 id = tid - 1;
        bool fromIn = _eligible(from);
        bool toIn = _eligible(to);
        if (!fromIn && !toIn) return;
        Index storage ix = _indexes[id];
        for (uint256 k; k < ix.n; k++) {
            // deferred sell fees go to the holders of before this transfer
            _release(id, k, ix);
            uint256 ps = _pots[id][k].perShare;
            if (ps == 0) continue;
            int256 d = SafeCast.toInt256(ps * amount);
            if (fromIn) _corrections[id][k][from] += d;
            if (toIn) _corrections[id][k][to] -= d;
        }
        if (fromIn && !toIn) ix.eligibleSupply -= amount;
        else if (!fromIn && toIn) ix.eligibleSupply += amount;
    }

    function _eligible(address a) internal view returns (bool) {
        return a != address(poolManager) && a != address(this) && a != DEAD && a != address(0);
    }

    /// @notice Fees a holder can claim now, one amount per asset of the index.
    function claimable(uint256 id, address account) public view returns (uint256[] memory out) {
        Index storage ix = _indexes[id];
        out = new uint256[](ix.n);
        if (!_eligible(account) || ix.token == address(0)) return out;
        uint256 bal = BellowsIndexToken(ix.token).balanceOf(account);
        for (uint256 k; k < ix.n; k++) {
            Pot storage pot = _pots[id][k];
            uint256 ps = pot.perShare + _releasable(pot, ix.eligibleSupply);
            int256 earned = SafeCast.toInt256(ps * bal) + _corrections[id][k][account];
            uint256 total = earned > 0 ? uint256(earned) / MAG : 0;
            uint256 done = withdrawn[id][k][account];
            out[k] = total > done ? total - done : 0;
        }
    }

    /// @notice Pays the caller its share of an index's fees, in each asset.
    function claim(uint256 id) external nonReentrant returns (uint256[] memory amounts) {
        Index storage ix = _indexes[id];
        for (uint256 k; k < ix.n; k++) _release(id, k, ix);
        amounts = claimable(id, msg.sender);
        Payment[] memory pay = new Payment[](amounts.length);
        for (uint256 k; k < amounts.length; k++) {
            withdrawn[id][k][msg.sender] += amounts[k];
            pay[k] = Payment(ix.assets[k], msg.sender, amounts[k]);
        }
        _payAll(pay);
        emit HoldersClaimed(id, msg.sender, amounts);
    }

    function creatorClaimable(uint256 id) external view returns (uint256[] memory out) {
        Index storage ix = _indexes[id];
        out = new uint256[](ix.n);
        bool few = ix.eligibleSupply < MIN_ELIGIBLE;
        for (uint256 k; k < out.length; k++) {
            Pot storage pot = _pots[id][k];
            out[k] = _creatorOwed[id][k] + (few && block.timestamp > pot.pendingAt ? pot.pending : 0);
        }
    }

    /// @notice Pays an index's creator its fees. Anyone may call it; the money only goes to the creator.
    function claimCreator(uint256 id) external nonReentrant returns (uint256[] memory amounts) {
        Index storage ix = _indexes[id];
        for (uint256 k; k < ix.n; k++) _release(id, k, ix);
        amounts = new uint256[](ix.n);
        Payment[] memory pay = new Payment[](ix.n);
        for (uint256 k; k < ix.n; k++) {
            amounts[k] = _creatorOwed[id][k];
            _creatorOwed[id][k] = 0;
            pay[k] = Payment(ix.assets[k], ix.creator, amounts[k]);
        }
        _payAll(pay);
        emit CreatorPaid(id, ix.creator, amounts);
    }

    /// @notice Pays the protocol's fees in one asset to the treasury. Anyone may call it.
    function claimProtocol(address asset) external nonReentrant returns (uint256 amount) {
        amount = protocolOwed[asset];
        protocolOwed[asset] = 0;
        Payment[] memory pay = new Payment[](1);
        pay[0] = Payment(asset, treasury, amount);
        _payAll(pay);
        emit ProtocolPaid(asset, treasury, amount);
    }

    function _payAll(Payment[] memory pay) internal {
        bool any;
        for (uint256 i; i < pay.length; i++) if (pay[i].amount > 0) any = true;
        if (any) poolManager.unlock(abi.encode(ACTION_PAY, pay));
    }

    // ---------------------------------------------------------------- unlock

    function unlockCallback(bytes calldata data) external onlyPoolManager returns (bytes memory) {
        uint8 action = abi.decode(data, (uint8));
        if (action == ACTION_LAUNCH) {
            (, uint256 id, LaunchParams memory p) = abi.decode(data, (uint8, uint256, LaunchParams));
            return _launchPools(id, p);
        }
        (, Payment[] memory pay) = abi.decode(data, (uint8, Payment[]));
        for (uint256 i; i < pay.length; i++) {
            if (pay[i].amount == 0) continue;
            Currency c = Currency.wrap(pay[i].asset);
            poolManager.burn(address(this), c.toId(), pay[i].amount);
            poolManager.take(c, pay[i].to, pay[i].amount);
        }
        return "";
    }

    function _settle(address currency, uint256 amount) internal {
        if (amount == 0) return;
        if (currency == address(0)) {
            poolManager.settle{value: amount}();
            return;
        }
        poolManager.sync(Currency.wrap(currency));
        _send(currency, address(poolManager), amount);
        poolManager.settle();
    }

    // ---------------------------------------------------------------- views

    function getIndex(uint256 id)
        external
        view
        returns (
            address token,
            address creator,
            uint16 fee,
            uint16 protocolShare,
            uint16 holdersShare,
            address[] memory assets,
            uint256 eligibleSupply
        )
    {
        Index storage ix = _indexes[id];
        assets = new address[](ix.n);
        for (uint256 k; k < ix.n; k++) assets[k] = ix.assets[k];
        return (ix.token, ix.creator, ix.feeBps, ix.protocolBps, ix.holdersBps, assets, ix.eligibleSupply);
    }

    function poolKeyOf(uint256 id, uint256 k) external view returns (PoolKey memory) {
        Index storage ix = _indexes[id];
        if (k >= ix.n) revert NoSuchPool();
        return _keyFor(ix.token, ix.assets[k]);
    }

    // ---------------------------------------------------------------- owner

    function setAsset(address asset, bool allowed) external onlyOwner {
        assetAllowed[asset] = allowed;
        emit AssetReviewed(asset, allowed);
    }

    /// @notice Terms for future launches only.
    function setTerms(uint16 feeBps_, uint16 protocolBps_, uint256 creationFee_) external onlyOwner {
        if (feeBps_ == 0 || feeBps_ > MAX_FEE_BPS || protocolBps_ > MAX_PROTOCOL_BPS) revert BadTerms();
        feeBps = feeBps_;
        protocolBps = protocolBps_;
        creationFee = creationFee_;
        emit TermsSet(feeBps_, protocolBps_, creationFee_);
    }

    function setTreasury(address treasury_) external onlyOwner {
        if (treasury_ == address(0)) revert ZeroAddress();
        treasury = treasury_;
        emit TreasurySet(treasury_);
    }

    function pauseLaunches(bool paused) external onlyOwner {
        launchesPaused = paused;
        emit LaunchesPaused(paused);
    }

    function transferOwnership(address to) external onlyOwner {
        pendingOwner = to;
        emit OwnershipTransferStarted(owner, to);
    }

    function acceptOwnership() external {
        if (msg.sender != pendingOwner) revert NotOwner();
        emit OwnershipTransferred(owner, msg.sender);
        owner = msg.sender;
        pendingOwner = address(0);
    }

    // ---------------------------------------------------------------- transfers

    function _pull(address token, address from, uint256 amount) internal {
        (bool ok, bytes memory ret) =
            token.call(abi.encodeCall(IERC20Minimal.transferFrom, (from, address(this), amount)));
        if (!ok || (ret.length != 0 && !abi.decode(ret, (bool)))) revert TransferFailed();
    }

    function _send(address token, address to, uint256 amount) internal {
        (bool ok, bytes memory ret) = token.call(abi.encodeCall(IERC20Minimal.transfer, (to, amount)));
        if (!ok || (ret.length != 0 && !abi.decode(ret, (bool)))) revert TransferFailed();
    }

    function _sendToken(address token, address to, uint256 amount) internal {
        _send(token, to, amount);
    }

    function _sendNative(address to, uint256 amount) internal {
        (bool ok,) = to.call{value: amount}("");
        if (!ok) revert TransferFailed();
    }

    // ---------------------------------------------------------------- hooks with no use here

    function beforeInitialize(address sender, PoolKey calldata, uint160) external view onlyPoolManager returns (bytes4) {
        if (sender != address(this)) revert NotLauncher();
        return IHooks.beforeInitialize.selector;
    }

    function beforeAddLiquidity(address sender, PoolKey calldata, ModifyLiquidityParams calldata, bytes calldata)
        external
        view
        onlyPoolManager
        returns (bytes4)
    {
        if (sender != address(this)) revert NotLauncher();
        return IHooks.beforeAddLiquidity.selector;
    }

    function beforeRemoveLiquidity(address, PoolKey calldata, ModifyLiquidityParams calldata, bytes calldata)
        external
        pure
        returns (bytes4)
    {
        revert LiquidityLocked();
    }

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

    function beforeDonate(address, PoolKey calldata, uint256, uint256, bytes calldata) external pure returns (bytes4) {
        revert HookNotImplemented();
    }

    function afterDonate(address, PoolKey calldata, uint256, uint256, bytes calldata) external pure returns (bytes4) {
        revert HookNotImplemented();
    }
}
