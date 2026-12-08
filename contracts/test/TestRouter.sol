// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {IPoolManager} from "v4-core/src/interfaces/IPoolManager.sol";
import {IUnlockCallback} from "v4-core/src/interfaces/callback/IUnlockCallback.sol";
import {PoolKey} from "v4-core/src/types/PoolKey.sol";
import {Currency} from "v4-core/src/types/Currency.sol";
import {BalanceDelta} from "v4-core/src/types/BalanceDelta.sol";
import {TickMath} from "v4-core/src/libraries/TickMath.sol";

interface IERC20Min {
    function transferFrom(address, address, uint256) external returns (bool);
}

/// Exact-input swaps on any v4 pool, to generate real Montra fees in fork tests. Tests only.
contract TestRouter is IUnlockCallback {
    IPoolManager public immutable manager;

    struct Call { address user; PoolKey key; bool zeroForOne; uint256 amountIn; address recipient; }

    constructor(IPoolManager manager_) { manager = manager_; }

    receive() external payable {}

    function swapExactIn(PoolKey calldata key, bool zeroForOne, uint256 amountIn, address recipient) external payable returns (uint256 out) {
        out = abi.decode(manager.unlock(abi.encode(Call(msg.sender, key, zeroForOne, amountIn, recipient))), (uint256));
        uint256 bal = address(this).balance;
        if (bal > 0) {
            (bool ok,) = msg.sender.call{value: bal}("");
            require(ok, "refund");
        }
    }

    function unlockCallback(bytes calldata data) external returns (bytes memory) {
        require(msg.sender == address(manager), "manager");
        Call memory c = abi.decode(data, (Call));
        BalanceDelta d = manager.swap(
            c.key,
            IPoolManager.SwapParams(c.zeroForOne, -int256(c.amountIn), c.zeroForOne ? TickMath.MIN_SQRT_PRICE + 1 : TickMath.MAX_SQRT_PRICE - 1),
            ""
        );
        (Currency cin, Currency cout) = c.zeroForOne ? (c.key.currency0, c.key.currency1) : (c.key.currency1, c.key.currency0);
        uint256 paid = uint256(uint128(-(c.zeroForOne ? d.amount0() : d.amount1())));
        uint256 out = uint256(uint128(c.zeroForOne ? d.amount1() : d.amount0()));
        if (cin.isAddressZero()) {
            manager.settle{value: paid}();
        } else {
            manager.sync(cin);
            require(IERC20Min(Currency.unwrap(cin)).transferFrom(c.user, address(manager), paid), "pay");
            manager.settle();
        }
        manager.take(cout, c.recipient, out);
        return abi.encode(out);
    }
}
