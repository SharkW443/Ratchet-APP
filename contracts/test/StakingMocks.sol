// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

// Test-only contracts for server/staking/test.ts. Never deploy them. The test puts their runtime code
// at fixed addresses with eth_simulateV1 state overrides, so they have no constructor and no
// immutables, and every token keeps balances in slot 0 and allowances in slot 1, where the test
// writes starting balances and approvals.

/// @dev Books shared by the mock tokens: balances (slot 0), allowances (slot 1), supply (slot 2) and a
/// pause switch (slot 3, a full word so nothing a derived mock adds packs into it) that makes every
/// transfer revert, like a frozen asset.
abstract contract MockBooks {
    mapping(address => uint256) public balanceOf;
    mapping(address => mapping(address => uint256)) public allowance;
    uint256 public totalSupply;
    uint256 public paused;

    function mint(address to, uint256 amount) external {
        balanceOf[to] += amount;
        totalSupply += amount;
    }

    function setPaused(bool p) external {
        paused = p ? 1 : 0;
    }

    function approve(address spender, uint256 amount) external returns (bool) {
        allowance[msg.sender][spender] = amount;
        return true;
    }

    /// @dev Moves `amount` out of `from` and delivers it less `feeBps`, which is burnt. Returns false,
    /// changing nothing, when the balance or (for `spend`) the caller's allowance is short.
    function _move(address from, address to, uint256 amount, bool spend, uint256 feeBps) internal returns (bool) {
        require(paused == 0, "paused");
        uint256 a = allowance[from][msg.sender];
        if (balanceOf[from] < amount || (spend && a < amount)) return false;
        if (spend && a != type(uint256).max) allowance[from][msg.sender] = a - amount;
        uint256 fee = (amount * feeBps) / 10_000;
        balanceOf[from] -= amount;
        balanceOf[to] += amount - fee;
        totalSupply -= fee;
        return true;
    }
}

/// @notice A plain ERC-20 that, like some early tokens, returns false instead of reverting.
contract MockERC20 is MockBooks {
    function transfer(address to, uint256 amount) external returns (bool) {
        return _move(msg.sender, to, amount, false, 0);
    }

    function transferFrom(address from, address to, uint256 amount) external returns (bool) {
        return _move(from, to, amount, true, 0);
    }
}

/// @notice Burns 1% of every transfer: the receiver gets 99%.
contract MockFeeERC20 is MockBooks {
    function transfer(address to, uint256 amount) external returns (bool) {
        require(_move(msg.sender, to, amount, false, 100), "transfer failed");
        return true;
    }

    function transferFrom(address from, address to, uint256 amount) external returns (bool) {
        require(_move(from, to, amount, true, 100), "transfer failed");
        return true;
    }
}

/// @notice Returns nothing from transfer and transferFrom, like USDT, and reverts when it fails.
contract MockNoBoolERC20 is MockBooks {
    function transfer(address to, uint256 amount) external {
        require(_move(msg.sender, to, amount, false, 0), "transfer failed");
    }

    function transferFrom(address from, address to, uint256 amount) external {
        require(_move(from, to, amount, true, 0), "transfer failed");
    }
}

interface IStakingClaim {
    function claim() external;
}

/// @notice On every transfer, calls back into `hook` (slot 4) to claim again, and keeps what that
/// call reverted with (`lastError`, packed beside it), to show the staking contract shuts the door on
/// reentry.
contract MockReentrantERC20 is MockBooks {
    address public hook;
    bytes4 public lastError;
    uint256 public reentries;

    function transfer(address to, uint256 amount) external returns (bool) {
        _reenter();
        return _move(msg.sender, to, amount, false, 0);
    }

    function transferFrom(address from, address to, uint256 amount) external returns (bool) {
        _reenter();
        return _move(from, to, amount, true, 0);
    }

    function _reenter() internal {
        if (hook == address(0)) return;
        reentries++;
        try IStakingClaim(hook).claim() {
            lastError = 0xffffffff; // got back in: the test fails on this
        } catch (bytes memory err) {
            lastError = bytes4(err);
        }
    }
}

/// @notice Many balances in one call: out[i * holders.length + j] = tokens[i].balanceOf(holders[j]).
contract BalanceLens {
    function balances(address[] calldata tokens, address[] calldata holders) external view returns (uint256[] memory out) {
        out = new uint256[](tokens.length * holders.length);
        for (uint256 i; i < tokens.length; ++i) {
            for (uint256 j; j < holders.length; ++j) out[i * holders.length + j] = MockBooks(tokens[i]).balanceOf(holders[j]);
        }
    }
}
