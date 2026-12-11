// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

// Work in progress: not tested yet, not externally audited and not deployed. Its tests will run on a
// local fork of Robinhood Chain (server/vault/test.ts). Built with `node contracts/compile.mjs --vault`.

import {IPoolManager} from "@uniswap/v4-core/src/interfaces/IPoolManager.sol";
import {IUnlockCallback} from "@uniswap/v4-core/src/interfaces/callback/IUnlockCallback.sol";
import {IHooks} from "@uniswap/v4-core/src/interfaces/IHooks.sol";
import {StateLibrary} from "@uniswap/v4-core/src/libraries/StateLibrary.sol";
import {SqrtPriceMath} from "@uniswap/v4-core/src/libraries/SqrtPriceMath.sol";
import {TickMath} from "@uniswap/v4-core/src/libraries/TickMath.sol";
import {FullMath} from "@uniswap/v4-core/src/libraries/FullMath.sol";
import {PoolKey} from "@uniswap/v4-core/src/types/PoolKey.sol";
import {PoolId, PoolIdLibrary} from "@uniswap/v4-core/src/types/PoolId.sol";
import {Currency} from "@uniswap/v4-core/src/types/Currency.sol";
import {BalanceDelta} from "@uniswap/v4-core/src/types/BalanceDelta.sol";
import {ModifyLiquidityParams, SwapParams} from "@uniswap/v4-core/src/types/PoolOperation.sol";

interface IERC20Balance {
    function balanceOf(address) external view returns (uint256);
}

/// @title Ratchet vault
/// @notice People deposit ETH and get shares (rvETH); the Ratchet agent provides liquidity with it in
/// Uniswap v4 pools on Robinhood Chain that the multisig approved. Deposits and ETH withdrawals wait in
/// a queue and go through together when the agent settles, at the vault's value then; the agent settles
/// at least once a day. 20% of any gain above the best price a share ever reached goes to the $RATCHET
/// burn, as new shares for the fee recipient.
/// @dev What protects depositors:
///  - The agent (operator) can only add and remove liquidity and swap, inside approved pools, with the
///    coins staying in this contract. No function sends the vault's coins anywhere but to a share
///    holder who exits, or to the pools while a position or swap settles in the same transaction.
///  - ETH that waits in the deposit queue, and ETH owed to people who withdrew, is never usable by the
///    agent: every agent action checks that the vault still holds it.
///  - `exitInKind` is always open, paused or not and whatever the agent does: it burns shares and pays
///    their exact share of every position, every token and the free ETH. It needs no price, so nobody
///    can push a price to take more than their share.
///  - Approved pools must have ETH as one side and a hook that can neither take coins (no return-delta
///    flags) nor block withdrawals (no remove-liquidity hooks).
///  - The owner (the multisig) approves pools, sets limits, replaces the agent and pauses; it cannot
///    move the vault's coins. There is no upgrade.
/// What does not: a bad or manipulated swap still loses money. Each swap may move the price at most
/// `maxImpactBps` and must return at least the agent's minimum, and settling is only done by the agent
/// or the multisig, who check prices first. The share price used for deposits and withdrawals is the
/// pools' spot price at settlement.
contract RatchetVault is IUnlockCallback {
    using PoolIdLibrary for PoolKey;
    using StateLibrary for IPoolManager;

    // ---------------------------------------------------------------- shares (ERC-20)

    string public constant name = "Ratchet Vault";
    string public constant symbol = "rvETH";
    uint8 public constant decimals = 18;
    uint256 public totalSupply;
    mapping(address => uint256) public balanceOf;
    mapping(address => mapping(address => uint256)) public allowance;

    // ---------------------------------------------------------------- limits

    uint256 public constant MAX_POOLS = 16;
    uint256 public constant MAX_POSITIONS = 16;
    uint256 public constant MAX_FEE_BPS = 3_000;
    uint256 public constant MAX_IMPACT_BPS = 1_000;
    /// @dev Virtual shares and wei: the first price is one share per wei and a donation can't make a
    /// later deposit round down to nothing.
    uint256 internal constant VIRTUAL = 1e9;
    /// @dev Hook flags refused in approved pools: before/after remove liquidity (bits 9 and 8) could
    /// block withdrawals, and the four return-delta flags (bits 3 to 0) could take coins.
    uint160 internal constant UNSAFE_HOOK_FLAGS = (1 << 9) | (1 << 8) | 0xF;

    IPoolManager public immutable poolManager;

    address public owner;
    address public pendingOwner;
    address public operator;
    /// @notice Gets the performance fee as shares; the Ratchet treasury redeems them and burns $RATCHET.
    address public feeRecipient;
    uint16 public feeBps;
    uint16 public maxImpactBps;
    bool public paused;
    /// @notice Deposits are refused once the vault's value at the last settlement plus the queue would pass this.
    uint256 public cap;
    uint256 public minDeposit;
    /// @notice The best price of a share so far, in wei per 1e18 shares, after fees: the fee is only on gains above it.
    uint256 public highWaterMark;
    uint256 public lastNav;
    uint64 public lastSettledAt;

    struct Pool {
        PoolKey key;
        bool allowed; // new money may go in; a pool that is no longer allowed can still be exited
    }

    Pool[] internal _pools;
    mapping(address => uint256) public poolOfToken; // index + 1: one pool per token, so each token has one price

    struct Position {
        uint8 pool;
        int24 tickLower;
        int24 tickUpper;
        uint128 liquidity;
        bytes32 salt;
    }

    Position[] internal _positions;
    uint256 public positionsOpened;

    // ---------------------------------------------------------------- queues

    struct Epoch {
        uint256 deposits; // wei that joined in this epoch
        uint256 shares; // shares those deposits got
        uint256 redeemed; // shares that left
        uint256 paid; // wei those shares got
    }

    struct Request {
        uint64 epoch;
        uint192 amount; // wei for a deposit, shares for a withdrawal
    }

    /// @notice Requests made now join this epoch; settling it opens the next.
    uint64 public epoch;
    mapping(uint256 => Epoch) public epochs;
    mapping(address => Request) public depositRequest;
    mapping(address => Request) public redeemRequest;
    uint256 public pendingDeposits; // wei in the deposit queue
    uint256 public pendingRedeems; // shares in the withdrawal queue, held by the vault
    uint256 public reservedEth; // wei settled for withdrawals and not claimed yet
    mapping(address => uint256) public ethOwed;

    uint256 internal _lock = 1;

    uint8 internal constant A_POKE = 1;
    uint8 internal constant A_MODIFY = 2;
    uint8 internal constant A_SWAP = 3;
    uint8 internal constant A_EXIT = 4;

    // ---------------------------------------------------------------- events

    event Transfer(address indexed from, address indexed to, uint256 amount);
    event Approval(address indexed owner, address indexed spender, uint256 amount);
    event DepositRequested(address indexed user, uint64 indexed epoch, uint256 amount);
    event DepositCancelled(address indexed user, uint256 amount);
    event RedeemRequested(address indexed user, uint64 indexed epoch, uint256 shares);
    event RedeemCancelled(address indexed user, uint256 shares);
    event DepositClaimed(address indexed user, uint64 indexed epoch, uint256 amount, uint256 shares);
    event RedeemClaimed(address indexed user, uint64 indexed epoch, uint256 shares, uint256 amount);
    event EthPaid(address indexed user, uint256 amount);
    event Settled(uint64 indexed epoch, uint256 nav, uint256 supply, uint256 deposits, uint256 shares, uint256 redeemed, uint256 paid, uint256 feeShares, uint256 pricePerShare);
    event ExitedInKind(address indexed user, uint256 shares, uint256 eth, uint256 skipMask);
    event PoolAdded(uint256 indexed pool, PoolId id, address token);
    event PoolAllowed(uint256 indexed pool, bool allowed);
    event LiquidityChanged(uint256 indexed position, uint256 indexed pool, int24 tickLower, int24 tickUpper, int256 liquidityDelta, int128 eth, int128 token);
    event Swapped(uint256 indexed pool, bool ethForToken, uint256 amountIn, uint256 amountOut);
    event OperatorSet(address operator);
    event FeeSet(address recipient, uint16 bps);
    event LimitsSet(uint256 cap, uint256 minDeposit, uint16 maxImpactBps);
    event Paused(bool paused);
    event OwnershipTransferStarted(address indexed from, address indexed to);
    event OwnershipTransferred(address indexed from, address indexed to);

    // ---------------------------------------------------------------- errors

    error NotOwner();
    error NotOperator();
    error NotPoolManager();
    error Locked();
    error IsPaused();
    error ZeroAmount();
    error BelowMinimum(uint256 minimum);
    error OverCap(uint256 cap);
    error NothingPending();
    error InsufficientShares();
    error InsufficientAllowance();
    error NotEnoughEth(uint256 needed, uint256 free);
    error ReservedEthUsed();
    error UseRequestDeposit();
    error BadPool();
    error UnsafeHook();
    error PoolNotInitialized();
    error TokenListed();
    error TooMany();
    error NoSuchPool();
    error NoSuchPosition();
    error PoolNotAllowed();
    error Slippage();
    error BadSetting();
    error TransferFailed(address token);
    error EthTransferFailed();

    // ---------------------------------------------------------------- modifiers

    modifier nonReentrant() {
        if (_lock != 1) revert Locked();
        _lock = 2;
        _;
        _lock = 1;
    }

    modifier onlyOwner() {
        if (msg.sender != owner) revert NotOwner();
        _;
    }

    modifier onlyOperator() {
        if (msg.sender != operator) revert NotOperator();
        _;
    }

    modifier onlyOperatorOrOwner() {
        if (msg.sender != operator && msg.sender != owner) revert NotOperator();
        _;
    }

    constructor(IPoolManager manager, address owner_, address operator_, address feeRecipient_, uint256 cap_) {
        poolManager = manager;
        owner = owner_;
        operator = operator_;
        feeRecipient = feeRecipient_;
        cap = cap_;
        feeBps = 2_000;
        maxImpactBps = 300;
        minDeposit = 0.001 ether;
        highWaterMark = 1e18;
        emit OwnershipTransferred(address(0), owner_);
        emit OperatorSet(operator_);
        emit FeeSet(feeRecipient_, 2_000);
    }

    /// @dev ETH only comes in from the pool manager; a plain transfer would not be a deposit.
    receive() external payable {
        if (msg.sender != address(poolManager)) revert UseRequestDeposit();
    }

    // ---------------------------------------------------------------- ERC-20

    function transfer(address to, uint256 amount) external returns (bool) {
        _move(msg.sender, to, amount);
        return true;
    }

    function transferFrom(address from, address to, uint256 amount) external returns (bool) {
        uint256 allowed = allowance[from][msg.sender];
        if (allowed != type(uint256).max) {
            if (allowed < amount) revert InsufficientAllowance();
            allowance[from][msg.sender] = allowed - amount;
        }
        _move(from, to, amount);
        return true;
    }

    function approve(address spender, uint256 amount) external returns (bool) {
        allowance[msg.sender][spender] = amount;
        emit Approval(msg.sender, spender, amount);
        return true;
    }

    // ---------------------------------------------------------------- deposit and withdraw

    /// @notice Joins the deposit queue with the ETH sent; shares come at the next settlement.
    function requestDeposit() external payable nonReentrant {
        if (paused) revert IsPaused();
        if (msg.value == 0) revert ZeroAmount();
        _sync(msg.sender);
        Request storage r = depositRequest[msg.sender];
        uint256 amount = uint256(r.amount) + msg.value;
        if (amount < minDeposit) revert BelowMinimum(minDeposit);
        if (lastNav + pendingDeposits + msg.value > cap) revert OverCap(cap);
        r.epoch = epoch;
        r.amount = uint192(amount);
        pendingDeposits += msg.value;
        emit DepositRequested(msg.sender, epoch, msg.value);
    }

    /// @notice Takes back ETH still waiting in the deposit queue.
    function cancelDeposit() external nonReentrant {
        _sync(msg.sender);
        uint256 amount = depositRequest[msg.sender].amount;
        if (amount == 0) revert NothingPending();
        delete depositRequest[msg.sender];
        pendingDeposits -= amount;
        emit DepositCancelled(msg.sender, amount);
        _sendEth(msg.sender, amount);
    }

    /// @notice Puts shares in the withdrawal queue; they are paid in ETH at the next settlement.
    function requestRedeem(uint256 shares) external nonReentrant {
        if (shares == 0) revert ZeroAmount();
        _sync(msg.sender);
        _move(msg.sender, address(this), shares);
        Request storage r = redeemRequest[msg.sender];
        r.epoch = epoch;
        r.amount += uint192(shares);
        pendingRedeems += shares;
        emit RedeemRequested(msg.sender, epoch, shares);
    }

    /// @notice Takes back shares still waiting in the withdrawal queue.
    function cancelRedeem() external nonReentrant {
        _sync(msg.sender);
        uint256 shares = redeemRequest[msg.sender].amount;
        if (shares == 0) revert NothingPending();
        delete redeemRequest[msg.sender];
        pendingRedeems -= shares;
        _move(address(this), msg.sender, shares);
        emit RedeemCancelled(msg.sender, shares);
    }

    /// @notice Collects what settled requests gave: shares for a deposit, ETH for a withdrawal.
    function claim() external nonReentrant returns (uint256 eth) {
        _sync(msg.sender);
        eth = ethOwed[msg.sender];
        if (eth > 0) {
            ethOwed[msg.sender] = 0;
            reservedEth -= eth;
            emit EthPaid(msg.sender, eth);
            _sendEth(msg.sender, eth);
        }
    }

    /// @notice Leaves at once, paused or not: burns `shares` and pays their exact part of the free ETH,
    /// of every token the vault holds and of every position, in the coins themselves. A pool whose bit
    /// is set in `skipMask` is left alone, for a token that can't be sent: its part stays in the vault.
    function exitInKind(uint256 shares, uint256 skipMask) external nonReentrant returns (uint256 eth) {
        if (shares == 0) revert ZeroAmount();
        if (balanceOf[msg.sender] < shares) revert InsufficientShares();
        uint256 supply = totalSupply;
        uint256 n = _pools.length;
        uint256 freeBefore = _freeEth();
        uint256[] memory tokens = new uint256[](n);
        for (uint256 i; i < n; i++) {
            if (skipMask & (1 << i) != 0) continue;
            tokens[i] = FullMath.mulDiv(IERC20Balance(_token(i)).balanceOf(address(this)), shares, supply);
        }
        _burn(msg.sender, shares);
        (uint256 ethFromPositions, uint256[] memory fromPositions) =
            abi.decode(poolManager.unlock(abi.encode(A_EXIT, shares, supply, skipMask)), (uint256, uint256[]));
        _dropEmpty();
        eth = FullMath.mulDiv(freeBefore, shares, supply) + ethFromPositions;
        emit ExitedInKind(msg.sender, shares, eth, skipMask);
        for (uint256 i; i < n; i++) {
            uint256 amount = tokens[i] + fromPositions[i];
            if (amount > 0) _send(_token(i), msg.sender, amount);
        }
        if (eth > 0) _sendEth(msg.sender, eth);
    }

    // ---------------------------------------------------------------- settlement

    /// @notice Prices the vault, takes the fee on any new high, turns the queued deposits into shares
    /// and the queued shares into ETH, and opens the next epoch. The vault must hold enough free ETH
    /// for the withdrawals (the agent unwinds first).
    function settle() external onlyOperatorOrOwner nonReentrant {
        if (_positions.length > 0) poolManager.unlock(abi.encode(A_POKE));
        uint256 nav = _nav();
        uint256 supply = totalSupply;
        uint256 feeShares;
        if (supply > 0) {
            uint256 price = _price(nav, supply);
            if (price > highWaterMark && feeBps > 0 && feeRecipient != address(0)) {
                uint256 gain = FullMath.mulDiv(price - highWaterMark, supply + VIRTUAL, 1e18);
                uint256 fee = gain * feeBps / 10_000;
                if (fee > 0 && fee < nav) {
                    feeShares = FullMath.mulDiv(fee, supply + VIRTUAL, nav + VIRTUAL - fee);
                    _mint(feeRecipient, feeShares);
                    supply += feeShares;
                }
            }
        }
        uint256 after_ = _price(nav, supply);
        if (supply > 0 && after_ > highWaterMark) highWaterMark = after_;

        uint64 id = epoch;
        uint256 deposits = pendingDeposits;
        uint256 redeemed = pendingRedeems;
        uint256 shares = deposits == 0 ? 0 : FullMath.mulDiv(deposits, supply + VIRTUAL, nav + VIRTUAL);
        if (deposits > 0 && shares == 0) revert ZeroAmount();
        uint256 paid = redeemed == 0 ? 0 : FullMath.mulDiv(redeemed, nav + VIRTUAL, supply + VIRTUAL);
        if (paid > nav) paid = nav;
        uint256 free = _freeEth() + deposits;
        if (paid > free) revert NotEnoughEth(paid, free);

        epochs[id] = Epoch(deposits, shares, redeemed, paid);
        pendingDeposits = 0;
        pendingRedeems = 0;
        reservedEth += paid;
        if (shares > 0) _mint(address(this), shares);
        if (redeemed > 0) _burn(address(this), redeemed);
        epoch = id + 1;
        lastNav = nav + deposits - paid;
        lastSettledAt = uint64(block.timestamp);
        emit Settled(id, nav, supply, deposits, shares, redeemed, paid, feeShares, after_);
    }

    // ---------------------------------------------------------------- the agent

    /// @notice Adds liquidity in an approved pool, to the position with the same range or a new one.
    function addLiquidity(uint256 pool, int24 tickLower, int24 tickUpper, uint128 liquidity, uint256 maxEth, uint256 maxToken)
        external
        onlyOperator
        nonReentrant
        returns (uint256 index)
    {
        if (paused) revert IsPaused();
        if (pool >= _pools.length) revert NoSuchPool();
        if (!_pools[pool].allowed) revert PoolNotAllowed();
        if (liquidity == 0) revert ZeroAmount();
        index = type(uint256).max;
        for (uint256 i; i < _positions.length; i++) {
            Position storage p = _positions[i];
            if (p.pool == pool && p.tickLower == tickLower && p.tickUpper == tickUpper) {
                index = i;
                break;
            }
        }
        if (index == type(uint256).max) {
            if (_positions.length >= MAX_POSITIONS) revert TooMany();
            index = _positions.length;
            _positions.push(Position(uint8(pool), tickLower, tickUpper, 0, bytes32(++positionsOpened)));
        }
        BalanceDelta d = abi.decode(poolManager.unlock(abi.encode(A_MODIFY, index, int256(uint256(liquidity)))), (BalanceDelta));
        if (_spent(d.amount0()) > maxEth || _spent(d.amount1()) > maxToken) revert Slippage();
        _checkReserved();
    }

    /// @notice Takes liquidity out of a position into the vault; works while paused.
    function removeLiquidity(uint256 index, uint128 liquidity, uint256 minEth, uint256 minToken) external onlyOperator nonReentrant {
        if (index >= _positions.length) revert NoSuchPosition();
        if (liquidity == 0 || liquidity > _positions[index].liquidity) revert ZeroAmount();
        BalanceDelta d = abi.decode(poolManager.unlock(abi.encode(A_MODIFY, index, -int256(uint256(liquidity)))), (BalanceDelta));
        if (_got(d.amount0()) < minEth || _got(d.amount1()) < minToken) revert Slippage();
        _dropEmpty();
        _checkReserved();
    }

    /// @notice Swaps in an approved pool: ETH for its token (not while paused, nor in a pool no longer
    /// allowed) or the token back to ETH (always). The swap stops before it moves the price more than
    /// `maxImpactBps`, and must return at least `minOut`.
    function swap(uint256 pool, bool ethForToken, uint256 amountIn, uint256 minOut) external onlyOperator nonReentrant returns (uint256 amountOut) {
        if (pool >= _pools.length) revert NoSuchPool();
        if (ethForToken && (paused || !_pools[pool].allowed)) revert PoolNotAllowed();
        if (amountIn == 0 || amountIn > uint256(type(int256).max)) revert ZeroAmount();
        BalanceDelta d = abi.decode(poolManager.unlock(abi.encode(A_SWAP, pool, ethForToken, amountIn)), (BalanceDelta));
        uint256 spent = ethForToken ? _spent(d.amount0()) : _spent(d.amount1());
        amountOut = ethForToken ? _got(d.amount1()) : _got(d.amount0());
        if (amountOut < minOut) revert Slippage();
        emit Swapped(pool, ethForToken, spent, amountOut);
        _checkReserved();
    }

    /// @notice Brings every position's earned fees into the vault.
    function collect() external onlyOperatorOrOwner nonReentrant {
        if (_positions.length > 0) poolManager.unlock(abi.encode(A_POKE));
    }

    // ---------------------------------------------------------------- the multisig

    /// @notice Approves a pool: ETH on one side, a token not listed yet, a hook that can't take coins or block exits.
    function addPool(PoolKey calldata key) external onlyOwner returns (uint256 index) {
        if (Currency.unwrap(key.currency0) != address(0) || Currency.unwrap(key.currency1) == address(0)) revert BadPool();
        if (uint160(address(key.hooks)) & UNSAFE_HOOK_FLAGS != 0) revert UnsafeHook();
        address token = Currency.unwrap(key.currency1);
        if (poolOfToken[token] != 0) revert TokenListed();
        if (_pools.length >= MAX_POOLS) revert TooMany();
        (uint160 sqrtP,,,) = poolManager.getSlot0(key.toId());
        if (sqrtP == 0) revert PoolNotInitialized();
        index = _pools.length;
        _pools.push(Pool(key, true));
        poolOfToken[token] = index + 1;
        emit PoolAdded(index, key.toId(), token);
    }

    /// @notice Stops (or restarts) new money going into a pool; its positions can always be closed.
    function setPoolAllowed(uint256 index, bool allowed) external onlyOwner {
        if (index >= _pools.length) revert NoSuchPool();
        _pools[index].allowed = allowed;
        emit PoolAllowed(index, allowed);
    }

    function setOperator(address operator_) external onlyOwner {
        operator = operator_;
        emit OperatorSet(operator_);
    }

    function setFee(address recipient, uint16 bps) external onlyOwner {
        if (bps > MAX_FEE_BPS) revert BadSetting();
        feeRecipient = recipient;
        feeBps = bps;
        emit FeeSet(recipient, bps);
    }

    function setLimits(uint256 cap_, uint256 minDeposit_, uint16 maxImpactBps_) external onlyOwner {
        if (maxImpactBps_ == 0 || maxImpactBps_ > MAX_IMPACT_BPS) revert BadSetting();
        cap = cap_;
        minDeposit = minDeposit_;
        maxImpactBps = maxImpactBps_;
        emit LimitsSet(cap_, minDeposit_, maxImpactBps_);
    }

    /// @notice Stops deposits and new positions; the agent or the multisig can pull this brake.
    function pause() external onlyOperatorOrOwner {
        paused = true;
        emit Paused(true);
    }

    function unpause() external onlyOwner {
        paused = false;
        emit Paused(false);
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

    // ---------------------------------------------------------------- views

    function poolCount() external view returns (uint256) {
        return _pools.length;
    }

    function poolAt(uint256 i) external view returns (PoolKey memory key, bool allowed) {
        if (i >= _pools.length) revert NoSuchPool();
        return (_pools[i].key, _pools[i].allowed);
    }

    function positionCount() external view returns (uint256) {
        return _positions.length;
    }

    function positionAt(uint256 i) external view returns (Position memory) {
        if (i >= _positions.length) revert NoSuchPosition();
        return _positions[i];
    }

    /// @notice The vault's value in wei at spot prices, fees not collected yet left out; queued deposits
    /// and ETH owed to people who withdrew are not part of it.
    function totalAssets() external view returns (uint256) {
        return _nav();
    }

    /// @notice What 1e18 shares are worth in wei now (before any fee).
    function pricePerShare() external view returns (uint256) {
        return _price(_nav(), totalSupply);
    }

    /// @notice A user's requests and what is ready to claim.
    function pendingOf(address user)
        external
        view
        returns (uint256 depositWaiting, uint256 redeemWaiting, uint256 sharesReady, uint256 ethReady)
    {
        Request memory d = depositRequest[user];
        if (d.amount > 0) {
            if (d.epoch < epoch) sharesReady = FullMath.mulDiv(d.amount, epochs[d.epoch].shares, epochs[d.epoch].deposits);
            else depositWaiting = d.amount;
        }
        Request memory r = redeemRequest[user];
        ethReady = ethOwed[user];
        if (r.amount > 0) {
            if (r.epoch < epoch) ethReady += FullMath.mulDiv(r.amount, epochs[r.epoch].paid, epochs[r.epoch].redeemed);
            else redeemWaiting = r.amount;
        }
    }

    // ---------------------------------------------------------------- pool manager

    function unlockCallback(bytes calldata data) external returns (bytes memory) {
        if (msg.sender != address(poolManager)) revert NotPoolManager();
        uint8 action = abi.decode(data, (uint8));
        if (action == A_POKE) {
            for (uint256 i; i < _positions.length; i++) {
                Position storage p = _positions[i];
                PoolKey memory key = _pools[p.pool].key;
                (BalanceDelta d,) = poolManager.modifyLiquidity(key, ModifyLiquidityParams(p.tickLower, p.tickUpper, 0, p.salt), "");
                _clear(key, d);
            }
            return "";
        }
        if (action == A_MODIFY) {
            (, uint256 index, int256 delta) = abi.decode(data, (uint8, uint256, int256));
            Position storage p = _positions[index];
            PoolKey memory key = _pools[p.pool].key;
            (BalanceDelta d,) = poolManager.modifyLiquidity(key, ModifyLiquidityParams(p.tickLower, p.tickUpper, delta, p.salt), "");
            p.liquidity = delta >= 0 ? p.liquidity + uint128(uint256(delta)) : p.liquidity - uint128(uint256(-delta));
            _clear(key, d);
            emit LiquidityChanged(index, p.pool, p.tickLower, p.tickUpper, delta, d.amount0(), d.amount1());
            return abi.encode(d);
        }
        if (action == A_SWAP) {
            (, uint256 pool, bool ethForToken, uint256 amountIn) = abi.decode(data, (uint8, uint256, bool, uint256));
            PoolKey memory key = _pools[pool].key;
            (uint160 sqrtP,,,) = poolManager.getSlot0(key.toId());
            uint256 step = uint256(sqrtP) * maxImpactBps / 20_000; // sqrt(1 ± x) ≈ 1 ± x/2
            uint160 limit = ethForToken ? uint160(uint256(sqrtP) - step) : uint160(uint256(sqrtP) + step);
            if (limit <= TickMath.MIN_SQRT_PRICE) limit = TickMath.MIN_SQRT_PRICE + 1;
            if (limit >= TickMath.MAX_SQRT_PRICE) limit = TickMath.MAX_SQRT_PRICE - 1;
            BalanceDelta d = poolManager.swap(key, SwapParams(ethForToken, -int256(amountIn), limit), "");
            _clear(key, d);
            return abi.encode(d);
        }
        // A_EXIT: the leaver's part of each position; principal is all theirs, earned fees are shared
        (, uint256 shares, uint256 supply, uint256 skipMask) = abi.decode(data, (uint8, uint256, uint256, uint256));
        uint256 eth;
        uint256[] memory tokens = new uint256[](_pools.length);
        for (uint256 i; i < _positions.length; i++) {
            Position storage p = _positions[i];
            if (skipMask & (1 << p.pool) != 0) continue;
            uint128 part = uint128(FullMath.mulDiv(p.liquidity, shares, supply));
            if (part == 0) continue;
            PoolKey memory key = _pools[p.pool].key;
            (BalanceDelta d, BalanceDelta fees) =
                poolManager.modifyLiquidity(key, ModifyLiquidityParams(p.tickLower, p.tickUpper, -int256(uint256(part)), p.salt), "");
            p.liquidity -= part;
            _clear(key, d);
            uint256 fee0 = _got(fees.amount0());
            uint256 fee1 = _got(fees.amount1());
            eth += _got(d.amount0()) - fee0 + FullMath.mulDiv(fee0, shares, supply);
            tokens[p.pool] += _got(d.amount1()) - fee1 + FullMath.mulDiv(fee1, shares, supply);
        }
        return abi.encode(eth, tokens);
    }

    // ---------------------------------------------------------------- internals

    /// @dev Pays what the vault owes the pool manager and takes what it is owed, into the vault.
    function _clear(PoolKey memory key, BalanceDelta d) internal {
        _clearOne(key.currency0, d.amount0());
        _clearOne(key.currency1, d.amount1());
    }

    function _clearOne(Currency c, int128 amount) internal {
        if (amount < 0) {
            uint256 owed = uint256(uint128(-amount));
            if (Currency.unwrap(c) == address(0)) {
                poolManager.settle{value: owed}();
            } else {
                poolManager.sync(c);
                _send(Currency.unwrap(c), address(poolManager), owed);
                poolManager.settle();
            }
        } else if (amount > 0) {
            poolManager.take(c, address(this), uint256(uint128(amount)));
        }
    }

    /// @dev ETH the agent may use: everything but the deposit queue and what withdrawals are owed.
    function _freeEth() internal view returns (uint256) {
        uint256 held = pendingDeposits + reservedEth;
        uint256 bal = address(this).balance;
        return bal > held ? bal - held : 0;
    }

    function _checkReserved() internal view {
        if (address(this).balance < pendingDeposits + reservedEth) revert ReservedEthUsed();
    }

    function _nav() internal view returns (uint256 nav) {
        nav = _freeEth();
        uint256 n = _pools.length;
        uint160[] memory prices = new uint160[](n);
        for (uint256 i; i < n; i++) {
            (prices[i],,,) = poolManager.getSlot0(_pools[i].key.toId());
            nav += _toEth(IERC20Balance(_token(i)).balanceOf(address(this)), prices[i]);
        }
        for (uint256 i; i < _positions.length; i++) {
            Position storage p = _positions[i];
            (uint256 a0, uint256 a1) = _amounts(p, prices[p.pool]);
            nav += a0 + _toEth(a1, prices[p.pool]);
        }
    }

    function _price(uint256 nav, uint256 supply) internal pure returns (uint256) {
        return FullMath.mulDiv(nav + VIRTUAL, 1e18, supply + VIRTUAL);
    }

    /// @dev Token (currency1) to wei at the pool's spot price: amount × 2^192 / sqrtP².
    function _toEth(uint256 amount, uint160 sqrtP) internal pure returns (uint256) {
        if (amount == 0 || sqrtP == 0) return 0;
        return FullMath.mulDiv(FullMath.mulDiv(amount, 1 << 96, sqrtP), 1 << 96, sqrtP);
    }

    function _amounts(Position storage p, uint160 sqrtP) internal view returns (uint256 a0, uint256 a1) {
        uint160 a = TickMath.getSqrtPriceAtTick(p.tickLower);
        uint160 b = TickMath.getSqrtPriceAtTick(p.tickUpper);
        if (sqrtP <= a) {
            a0 = SqrtPriceMath.getAmount0Delta(a, b, p.liquidity, false);
        } else if (sqrtP < b) {
            a0 = SqrtPriceMath.getAmount0Delta(sqrtP, b, p.liquidity, false);
            a1 = SqrtPriceMath.getAmount1Delta(a, sqrtP, p.liquidity, false);
        } else {
            a1 = SqrtPriceMath.getAmount1Delta(a, b, p.liquidity, false);
        }
    }

    function _token(uint256 pool) internal view returns (address) {
        return Currency.unwrap(_pools[pool].key.currency1);
    }

    /// @dev Removes positions left with no liquidity (the last one moves into the gap).
    function _dropEmpty() internal {
        uint256 i = _positions.length;
        while (i > 0) {
            i--;
            if (_positions[i].liquidity == 0) {
                _positions[i] = _positions[_positions.length - 1];
                _positions.pop();
            }
        }
    }

    /// @dev Turns settled requests into shares (sent now) and ETH (owed until claimed).
    function _sync(address user) internal {
        Request memory d = depositRequest[user];
        if (d.amount > 0 && d.epoch < epoch) {
            Epoch storage e = epochs[d.epoch];
            uint256 shares = FullMath.mulDiv(d.amount, e.shares, e.deposits);
            delete depositRequest[user];
            _move(address(this), user, shares);
            emit DepositClaimed(user, d.epoch, d.amount, shares);
        }
        Request memory r = redeemRequest[user];
        if (r.amount > 0 && r.epoch < epoch) {
            Epoch storage e = epochs[r.epoch];
            uint256 eth = FullMath.mulDiv(r.amount, e.paid, e.redeemed);
            delete redeemRequest[user];
            ethOwed[user] += eth;
            emit RedeemClaimed(user, r.epoch, r.amount, eth);
        }
    }

    function _spent(int128 amount) internal pure returns (uint256) {
        return amount < 0 ? uint256(uint128(-amount)) : 0;
    }

    function _got(int128 amount) internal pure returns (uint256) {
        return amount > 0 ? uint256(uint128(amount)) : 0;
    }

    function _move(address from, address to, uint256 amount) internal {
        uint256 bal = balanceOf[from];
        if (bal < amount) revert InsufficientShares();
        unchecked {
            balanceOf[from] = bal - amount;
        }
        balanceOf[to] += amount;
        emit Transfer(from, to, amount);
    }

    function _mint(address to, uint256 amount) internal {
        totalSupply += amount;
        balanceOf[to] += amount;
        emit Transfer(address(0), to, amount);
    }

    function _burn(address from, uint256 amount) internal {
        balanceOf[from] -= amount;
        totalSupply -= amount;
        emit Transfer(from, address(0), amount);
    }

    function _send(address token, address to, uint256 amount) internal {
        (bool ok, bytes memory ret) = token.call(abi.encodeWithSelector(0xa9059cbb, to, amount));
        if (!ok || (ret.length > 0 && !abi.decode(ret, (bool))) || (ret.length == 0 && token.code.length == 0)) revert TransferFailed(token);
    }

    function _sendEth(address to, uint256 amount) internal {
        (bool ok,) = to.call{value: amount}("");
        if (!ok) revert EthTransferFailed();
    }
}
