// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {IPoolManager} from "v4-core/src/interfaces/IPoolManager.sol";
import {IUnlockCallback} from "v4-core/src/interfaces/callback/IUnlockCallback.sol";
import {PoolKey} from "v4-core/src/types/PoolKey.sol";
import {Currency} from "v4-core/src/types/Currency.sol";
import {IHooks} from "v4-core/src/interfaces/IHooks.sol";
import {BalanceDelta} from "v4-core/src/types/BalanceDelta.sol";
import {TickMath} from "v4-core/src/libraries/TickMath.sol";
import {ILaunchHook, ILaunchToken} from "./IMontra.sol";

/// @title BurnEngine: HYPE sent here can only buy $EQX on Montra and destroy it
/// @notice Satburn's BurnEngine, narrowed to one coin. Every wei of HYPE that reaches this contract (the 70% of desk
///         profit bridged back from Hyperliquid, and the FeeVault's fallback burns) can do exactly one thing: swap
///         for $EQX in its Montra Uniswap v4 pool, and the $EQX bought goes to the dead address in the same
///         transaction. There is no withdraw, no sweep, no upgrade, and no other token it can buy.
///
///         The coin is bound once, by the EquinoxFeeVault (`vault`, fixed at deploy), when the vault launches or
///         enlists $EQX. Nobody else can bind or rebind it.
///
///         Sandwich protection: the operator burns with an explicit `minOut`, at most `maxPerRun`, at most once per
///         `cooldown`. If the operator leaves a funded engine alone for `staleAfter`, anyone can run a small burn
///         (`maxPerRun / 10`) with their own `minOut`, so funds can't sit stuck behind a missing operator.
///         The owner can only name the operator and hand over ownership.
contract BurnEngine is IUnlockCallback {
    address public constant DEAD = 0x000000000000000000000000000000000000dEaD;

    IPoolManager public immutable manager;
    address public immutable factory;
    address public immutable hook;
    address public immutable vault;
    uint256 public immutable maxPerRun;
    uint256 public immutable cooldown;
    uint256 public immutable staleAfter;

    address public owner;
    address public operator;
    address public token;

    uint256 public funded; // all HYPE ever received
    uint256 public spent; // all HYPE ever swapped for $EQX
    uint256 public burned; // all $EQX ever sent to the dead address
    uint64 public lastRun; // last burn, or the first funding of an empty engine (the operator's grace period)
    uint64 public runs;

    uint256 private locked = 1;
    bool private swapping;

    event Funded(address indexed from, uint256 amount);
    event Bound(address indexed token, bytes32 indexed poolId);
    event Burned(address indexed caller, uint256 hypeIn, uint256 tokensBurned);
    event OperatorSet(address indexed operator);
    event OwnerSet(address indexed owner);

    error NotOwner();
    error NotVault();
    error NotAllowed();
    error TooSoon();
    error Nothing();
    error Slippage(uint256 out, uint256 minOut);
    error NotManager();
    error BadConfig();
    error NotMontra();
    error NotBound();
    error AlreadyBound();
    error Reentrancy();

    modifier nonReentrant() {
        if (locked != 1) revert Reentrancy();
        locked = 2;
        _;
        locked = 1;
    }

    constructor(
        address manager_,
        address factory_,
        address hook_,
        address vault_,
        address owner_,
        address operator_,
        uint256 maxPerRun_,
        uint256 cooldown_,
        uint256 staleAfter_
    ) {
        if (manager_ == address(0) || factory_ == address(0) || hook_ == address(0) || vault_ == address(0) || owner_ == address(0)) {
            revert BadConfig();
        }
        if (maxPerRun_ == 0 || cooldown_ < 5 minutes || staleAfter_ < cooldown_) revert BadConfig();
        manager = IPoolManager(manager_);
        factory = factory_;
        hook = hook_;
        vault = vault_;
        maxPerRun = maxPerRun_;
        cooldown = cooldown_;
        staleAfter = staleAfter_;
        owner = owner_;
        operator = operator_;
        emit OwnerSet(owner_);
        emit OperatorSet(operator_);
    }

    // ------------------------------------------------------------------ funding

    /// @notice Plain HYPE transfers are credited to the burn (a Relay delivery lands here like any other transfer).
    receive() external payable {
        _credit();
    }

    function fund() external payable {
        _credit();
    }

    function _credit() private {
        if (swapping) return; // never during a swap: the PoolManager pays out the coin, not HYPE
        if (msg.value == 0) revert Nothing();
        if (address(this).balance == msg.value) lastRun = uint64(block.timestamp); // empty engine: grace starts now
        funded += msg.value;
        emit Funded(msg.sender, msg.value);
    }

    /// @notice Called once by the vault when it launches or enlists $EQX.
    function bind(address token_) external {
        if (msg.sender != vault) revert NotVault();
        if (token != address(0)) revert AlreadyBound();
        poolKeyOf(token_); // reverts unless a HYPE-quoted Montra coin
        token = token_;
        emit Bound(token_, ILaunchToken(token_).poolId());
    }

    // ------------------------------------------------------------------ views

    function balance() public view returns (uint256) {
        return address(this).balance;
    }

    /// @notice A coin's Montra pool key; reverts for anything that is not a HYPE-quoted Montra coin.
    function poolKeyOf(address t) public view returns (PoolKey memory key) {
        if (t.code.length == 0) revert NotMontra();
        if (ILaunchToken(t).factory() != factory || ILaunchToken(t).hook() != hook) revert NotMontra();
        (address c0, address c1, uint24 fee, int24 spacing, address hooks) = ILaunchHook(hook).poolKey(ILaunchToken(t).poolId());
        if (c0 != address(0) || c1 != t || hooks != hook) revert NotMontra();
        key = PoolKey(Currency.wrap(c0), Currency.wrap(c1), fee, spacing, IHooks(hooks));
    }

    /// @notice HYPE the next run may spend, and whether `who` may run it now.
    function nextRun(address who) public view returns (uint256 amount, bool allowed) {
        bool isOperator = who == operator;
        bool stale = block.timestamp >= uint256(lastRun) + staleAfter;
        allowed = token != address(0)
            && ((isOperator && (runs == 0 || block.timestamp >= uint256(lastRun) + cooldown)) || (!isOperator && stale));
        uint256 cap = isOperator ? maxPerRun : maxPerRun / 10;
        uint256 bal = address(this).balance;
        amount = bal < cap ? bal : cap;
    }

    // ------------------------------------------------------------------ burning

    /// @notice Buy $EQX with up to one run of HYPE and send every coin bought to the dead address.
    function burn(uint256 minOut) external nonReentrant returns (uint256 out) {
        if (token == address(0)) revert NotBound();
        (uint256 amount, bool allowed) = nextRun(msg.sender);
        if (!allowed) {
            if (msg.sender == operator) revert TooSoon();
            revert NotAllowed();
        }
        if (amount == 0) revert Nothing();
        lastRun = uint64(block.timestamp);

        address t = token;
        uint256 before = ILaunchToken(t).balanceOf(address(this));
        swapping = true;
        uint256 paid = abi.decode(manager.unlock(abi.encode(amount)), (uint256));
        swapping = false;
        out = ILaunchToken(t).balanceOf(address(this)) - before;
        if (out < minOut || out == 0) revert Slippage(out, minOut);
        if (!ILaunchToken(t).transfer(DEAD, out)) revert BadConfig();

        spent += paid;
        burned += out;
        runs += 1;
        emit Burned(msg.sender, paid, out);
    }

    function unlockCallback(bytes calldata data) external returns (bytes memory) {
        if (msg.sender != address(manager) || !swapping) revert NotManager();
        uint256 amount = abi.decode(data, (uint256));
        PoolKey memory key = poolKeyOf(token);
        // HYPE is currency0 in every Montra HYPE pool: buying the coin is zeroForOne.
        BalanceDelta delta = manager.swap(
            key,
            IPoolManager.SwapParams({zeroForOne: true, amountSpecified: -int256(amount), sqrtPriceLimitX96: TickMath.MIN_SQRT_PRICE + 1}),
            ""
        );
        uint256 owe = uint256(uint128(-delta.amount0()));
        if (owe > amount) revert BadConfig();
        manager.settle{value: owe}();
        manager.take(key.currency1, address(this), uint256(uint128(delta.amount1())));
        return abi.encode(owe);
    }

    // ------------------------------------------------------------------ admin

    function setOperator(address op) external {
        if (msg.sender != owner) revert NotOwner();
        operator = op;
        emit OperatorSet(op);
    }

    function transferOwnership(address to) external {
        if (msg.sender != owner) revert NotOwner();
        if (to == address(0)) revert BadConfig();
        owner = to;
        emit OwnerSet(to);
    }
}
