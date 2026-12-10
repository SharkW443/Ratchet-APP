// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

// Tested by simulation only (server/staking/test.ts: eth_simulateV1 on Robinhood Chain, nothing sent).
// Not externally audited and not deployed. Built with `node contracts/compile.mjs --staking`.

interface IERC20Like {
    function balanceOf(address) external view returns (uint256);
    function transfer(address, uint256) external returns (bool);
    function transferFrom(address, address, uint256) external returns (bool);
}

/// @title Ratchet staking
/// @notice Stake $RATCHET and earn what the Ratchet treasury deposits: wrapped ETH, USDG, tokenized
/// stocks and the other assets its rewards pools collect as trading fees. Every deposit streams to
/// stakers pro rata over `duration`. While nobody stakes, the stream pauses instead of running out,
/// so no deposit is ever lost.
/// @dev Nobody but a staker can move that staker's tokens: there is no admin withdrawal, no pause and
/// no upgrade. The owner (the treasury) can list reward assets and choose who may deposit them; it can
/// recover only tokens that are neither staked nor listed as a reward.
contract RatchetStaking {
    struct Reward {
        uint64 periodFinish; // when the current stream ends (moves later while nobody stakes)
        uint64 lastUpdate; // last time perToken was brought up to date
        uint256 rate; // reward per second, × ONE
        uint256 perToken; // reward earned by one staked unit since the start, × ONE
        uint256 deposited; // every amount ever deposited, for the record
        uint256 claimed; // every amount ever paid to stakers
    }

    /// @dev 1e36 keeps a 6-decimal reward exact enough even with a billion 18-decimal tokens staked.
    uint256 internal constant ONE = 1e36;
    uint256 public constant MAX_REWARDS = 16;

    IERC20Like public immutable stakingToken;
    uint256 public immutable duration;

    address public owner;
    address public pendingOwner;
    mapping(address => bool) public isDistributor;

    address[] internal rewardList;
    mapping(address => bool) public isReward;
    mapping(address => Reward) public rewardData;
    mapping(address => mapping(address => uint256)) public perTokenPaid; // staker => reward => perToken at last update
    mapping(address => mapping(address => uint256)) public owed; // staker => reward => earned, not yet claimed

    uint256 public totalStaked;
    mapping(address => uint256) public balanceOf;

    uint256 private locked = 1;

    event Staked(address indexed user, uint256 amount);
    event Withdrawn(address indexed user, uint256 amount);
    event RewardPaid(address indexed user, address indexed token, uint256 amount);
    event RewardListed(address indexed token);
    event RewardDeposited(address indexed token, uint256 amount, uint256 perDay, uint256 periodFinish);
    event DistributorSet(address indexed who, bool allowed);
    event OwnershipTransferStarted(address indexed from, address indexed to);
    event OwnershipTransferred(address indexed from, address indexed to);
    event Recovered(address indexed token, address indexed to, uint256 amount);

    error NotOwner();
    error NotPendingOwner();
    error NotDistributor();
    error ZeroAmount();
    error ZeroAddress();
    error BadDuration();
    error NotListed();
    error AlreadyListed();
    error NotAContract();
    error TooManyRewards();
    error StakingTokenCannotBeReward();
    error InsufficientStake();
    error CannotRecover();
    error TransferFailed();
    error Reentrancy();

    constructor(address stakingToken_, address owner_, uint256 duration_) {
        if (stakingToken_ == address(0) || owner_ == address(0)) revert ZeroAddress();
        if (duration_ < 1 hours || duration_ > 90 days) revert BadDuration();
        stakingToken = IERC20Like(stakingToken_);
        duration = duration_;
        owner = owner_;
        isDistributor[owner_] = true;
        emit OwnershipTransferred(address(0), owner_);
        emit DistributorSet(owner_, true);
    }

    modifier nonReentrant() {
        if (locked != 1) revert Reentrancy();
        locked = 2;
        _;
        locked = 1;
    }

    modifier onlyOwner() {
        if (msg.sender != owner) revert NotOwner();
        _;
    }

    // ------------------------------------------------------------------ stakers

    function stake(uint256 amount) external nonReentrant {
        if (amount == 0) revert ZeroAmount();
        _update(msg.sender);
        uint256 got = _pull(address(stakingToken), msg.sender, amount);
        balanceOf[msg.sender] += got;
        totalStaked += got;
        emit Staked(msg.sender, got);
    }

    function withdraw(uint256 amount) public nonReentrant {
        if (amount == 0) revert ZeroAmount();
        if (amount > balanceOf[msg.sender]) revert InsufficientStake();
        _update(msg.sender);
        balanceOf[msg.sender] -= amount;
        totalStaked -= amount;
        _push(address(stakingToken), msg.sender, amount);
        emit Withdrawn(msg.sender, amount);
    }

    /// @notice Pays out everything earned so far, in every reward asset.
    function claim() public nonReentrant {
        _update(msg.sender);
        uint256 n = rewardList.length;
        for (uint256 i; i < n; ++i) _pay(rewardList[i]);
    }

    /// @notice Pays out one reward asset. Rewards cannot be delisted, so if one asset ever stops
    /// transferring (paused, frozen), `claim` reverts and this still pays the others.
    function claimReward(address token) external nonReentrant {
        if (!isReward[token]) revert NotListed();
        _update(msg.sender);
        _pay(token);
    }

    /// @notice Withdraws the whole stake and claims every reward. If a reward asset cannot be sent,
    /// `withdraw` and `claimReward` still work one by one.
    function exit() external {
        uint256 bal = balanceOf[msg.sender];
        if (bal > 0) withdraw(bal);
        claim();
    }

    // ------------------------------------------------------------------ treasury

    /// @notice Streams `amount` of a listed reward to stakers, together with what is left of the
    /// current stream. A deposit at least as large as that leftover starts a fresh stream of
    /// `duration`; a smaller one moves the end out only in proportion, by (duration - remaining) ×
    /// amount / leftover, and so at most doubles the rate. Regular deposits settle into a steady
    /// stream that pays what comes in, and a dust deposit moves the end by next to nothing instead
    /// of stretching the rest of the stream over a new `duration`.
    function deposit(address token, uint256 amount) external nonReentrant {
        if (!isDistributor[msg.sender]) revert NotDistributor();
        if (!isReward[token]) revert NotListed();
        if (amount == 0) revert ZeroAmount();
        _update(address(0)); // also moves a paused stream's end, so `remaining` counts only time with stakers
        uint256 got = _pull(token, msg.sender, amount);
        Reward storage r = rewardData[token];
        uint256 nowTs = block.timestamp;
        uint256 remaining = r.periodFinish > nowTs ? r.periodFinish - nowTs : 0; // never above duration
        uint256 left = remaining * r.rate; // not streamed yet, × ONE
        uint256 added = got * ONE;
        // added < left means a live stream (remaining > 0), so `span` is never 0
        uint256 span = added >= left ? duration : remaining + ((duration - remaining) * added) / left;
        r.rate = (added + left) / span;
        r.periodFinish = uint64(nowTs + span);
        r.lastUpdate = uint64(nowTs);
        r.deposited += got;
        emit RewardDeposited(token, got, (r.rate * 1 days) / ONE, nowTs + span);
    }

    /// @notice Lists a reward asset for good: rewards cannot be delisted, which keeps every loop
    /// bounded by MAX_REWARDS and every listed balance out of the owner's reach.
    function listReward(address token) external onlyOwner {
        if (token == address(0)) revert ZeroAddress();
        if (token == address(stakingToken)) revert StakingTokenCannotBeReward();
        if (isReward[token]) revert AlreadyListed();
        if (token.code.length == 0) revert NotAContract();
        if (rewardList.length >= MAX_REWARDS) revert TooManyRewards();
        isReward[token] = true;
        rewardList.push(token);
        rewardData[token].lastUpdate = uint64(block.timestamp);
        emit RewardListed(token);
    }

    function setDistributor(address who, bool allowed) external onlyOwner {
        isDistributor[who] = allowed;
        emit DistributorSet(who, allowed);
    }

    /// @notice Sends back a token sent here by mistake. Staked tokens and reward assets are out of reach.
    function recover(address token, address to, uint256 amount) external onlyOwner nonReentrant {
        if (token == address(stakingToken) || isReward[token]) revert CannotRecover();
        _push(token, to, amount);
        emit Recovered(token, to, amount);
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

    // ------------------------------------------------------------------ views

    function rewardTokens() external view returns (address[] memory) {
        return rewardList;
    }

    function earned(address user, address token) public view returns (uint256) {
        return owed[user][token] + (balanceOf[user] * (_perTokenNow(rewardData[token]) - perTokenPaid[user][token])) / ONE;
    }

    /// @notice Everything `user` can claim now, one amount per reward asset in `rewardTokens()` order.
    function earnedAll(address user) external view returns (address[] memory tokens, uint256[] memory amounts) {
        tokens = rewardList;
        amounts = new uint256[](tokens.length);
        for (uint256 i; i < tokens.length; ++i) amounts[i] = earned(user, tokens[i]);
    }

    /// @notice Each reward's stream: amount per day while someone stakes, its end, and the running totals.
    function streams()
        external
        view
        returns (address[] memory tokens, uint256[] memory perDay, uint256[] memory periodFinish, uint256[] memory deposited, uint256[] memory claimed)
    {
        tokens = rewardList;
        uint256 n = tokens.length;
        perDay = new uint256[](n);
        periodFinish = new uint256[](n);
        deposited = new uint256[](n);
        claimed = new uint256[](n);
        for (uint256 i; i < n; ++i) {
            Reward storage r = rewardData[tokens[i]];
            bool live = _finishNow(r) > block.timestamp;
            perDay[i] = live ? (r.rate * 1 days) / ONE : 0;
            periodFinish[i] = _finishNow(r);
            deposited[i] = r.deposited;
            claimed[i] = r.claimed;
        }
    }

    // ------------------------------------------------------------------ internals

    /// @dev Where the stream ends counting a pause that has not been written yet.
    function _finishNow(Reward storage r) internal view returns (uint256) {
        if (totalStaked == 0 && r.lastUpdate < r.periodFinish) return block.timestamp + (r.periodFinish - r.lastUpdate);
        return r.periodFinish;
    }

    function _perTokenNow(Reward storage r) internal view returns (uint256) {
        if (totalStaked == 0) return r.perToken;
        uint256 end = block.timestamp < r.periodFinish ? block.timestamp : r.periodFinish;
        if (end <= r.lastUpdate) return r.perToken;
        return r.perToken + ((end - r.lastUpdate) * r.rate) / totalStaked;
    }

    /// @dev Brings every stream up to date, and `user`'s earnings with it (none for address(0)).
    function _update(address user) internal {
        uint256 n = rewardList.length;
        uint256 nowTs = block.timestamp;
        for (uint256 i; i < n; ++i) {
            address token = rewardList[i];
            Reward storage r = rewardData[token];
            if (totalStaked == 0) {
                // nobody to pay: the rest of the stream waits for the first staker
                if (r.lastUpdate < r.periodFinish) r.periodFinish = uint64(nowTs + (r.periodFinish - r.lastUpdate));
            } else {
                r.perToken = _perTokenNow(r);
            }
            r.lastUpdate = uint64(nowTs);
            if (user != address(0)) {
                owed[user][token] += (balanceOf[user] * (r.perToken - perTokenPaid[user][token])) / ONE;
                perTokenPaid[user][token] = r.perToken;
            }
        }
    }

    /// @dev Sends what `msg.sender` is owed in `token`; `_update(msg.sender)` must have run first.
    function _pay(address token) internal {
        uint256 amount = owed[msg.sender][token];
        if (amount == 0) return;
        owed[msg.sender][token] = 0;
        rewardData[token].claimed += amount;
        _push(token, msg.sender, amount);
        emit RewardPaid(msg.sender, token, amount);
    }

    /// @dev Takes `amount` and returns what actually arrived, for tokens that charge on transfer.
    function _pull(address token, address from, uint256 amount) internal returns (uint256) {
        uint256 before = IERC20Like(token).balanceOf(address(this));
        _call(token, abi.encodeCall(IERC20Like.transferFrom, (from, address(this), amount)));
        uint256 got = IERC20Like(token).balanceOf(address(this)) - before;
        if (got == 0) revert ZeroAmount();
        return got;
    }

    function _push(address token, address to, uint256 amount) internal {
        if (to == address(0)) revert ZeroAddress();
        _call(token, abi.encodeCall(IERC20Like.transfer, (to, amount)));
    }

    /// @dev A token call that must not fail: it may return true or, like USDT, nothing at all; but
    /// "nothing" from an address without code is not a transfer.
    function _call(address token, bytes memory data) private {
        (bool ok, bytes memory ret) = token.call(data);
        if (!ok || (ret.length == 0 ? token.code.length == 0 : !abi.decode(ret, (bool)))) revert TransferFailed();
    }
}
