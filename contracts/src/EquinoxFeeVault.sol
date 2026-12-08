// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {LaunchParams, ILaunchFactory, ILaunchHook, ILaunchToken} from "./IMontra.sol";

interface IBurnEngine {
    function bind(address token) external;
    function fund() external payable;
}

/// @title EquinoxFeeVault: the Montra fee recipient for $EQX
/// @notice Satburn's vault pattern, for one coin. $EQX is launched on Montra through this vault, which forces the
///         pool's creator-fee recipient to itself (one recipient, 100%). Montra's hook only lets the current
///         recipient move the recipient slot, and this contract has no function that calls `updateRecipient`, so the
///         fee route is locked to the vault for the life of the pool.
///
///         Creator fees (native HYPE) are claimed here by anyone and held for the desk. Only the operator can
///         release them, only to the configured bridge wallet, at most `maxReleasePerRun` per `releaseCooldown`.
///         From the bridge wallet the operator's pipeline bridges them to Hyperliquid with Relay, where they fund
///         the funding-arbitrage desk on Hyperliquid and Lighter.
///         If the operator releases nothing for `staleAfter`, anyone can send the unreleased balance to the
///         BurnEngine instead (buy-and-burn $EQX), so fees can never sit stuck and a stranger can never take them.
///
///         Trust: the owner names the operator and the bridge wallet. Released HYPE leaves on-chain custody and is
///         held by the operator's wallets (Elysium bridge wallet, Hyperliquid and Lighter accounts) until 70% of
///         the desk's profit comes back to the BurnEngine. Elysium cannot reach HyperCore on chain, so that leg is
///         operator-custodied by necessity; this vault bounds how fast it can be fed.
contract EquinoxFeeVault {
    uint256 public constant MIN_CLAIM = 0.0001 ether;

    ILaunchFactory public immutable factory;
    ILaunchHook public immutable hook;
    IBurnEngine public immutable burnEngine;
    uint256 public immutable maxReleasePerRun;
    uint256 public immutable releaseCooldown;
    uint256 public immutable staleAfter;

    address public owner;
    address public operator;
    address public bridge;

    address public token; // $EQX, set once by launch or enlist
    bytes32 public poolId;
    uint64 public boundAt;
    uint64 public lastRelease; // operator activity; starts when the coin is bound

    uint256 public claimed; // all creator fees ever claimed
    uint256 public deskBalance; // claimed and not yet released (or fallback-burned)
    uint256 public released; // all HYPE ever released to the bridge wallet
    uint256 public toBurn; // all HYPE ever routed to the BurnEngine by fallbackBurn
    uint64 public releases;

    uint256 private locked = 1;

    event Launched(address indexed token, bytes32 indexed poolId);
    event Enlisted(address indexed token, bytes32 indexed poolId);
    event Claimed(address indexed caller, uint256 amount);
    event Released(address indexed bridge, uint256 amount);
    event FallbackBurn(address indexed caller, uint256 amount);
    event OperatorSet(address indexed operator);
    event BridgeSet(address indexed bridge);
    event OwnerSet(address indexed owner);

    error NotOwner();
    error NotOperator();
    error NotRecipient();
    error BadConfig();
    error AlreadyBound();
    error NotBound();
    error TooMuch();
    error TooSoon();
    error Nothing();
    error Reentrancy();
    error SendFailed();
    error NotStale();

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

    constructor(
        address factory_,
        address hook_,
        address burnEngine_,
        address owner_,
        address operator_,
        address bridge_,
        uint256 maxReleasePerRun_,
        uint256 releaseCooldown_,
        uint256 staleAfter_
    ) {
        if (factory_ == address(0) || hook_ == address(0) || burnEngine_ == address(0) || owner_ == address(0)) revert BadConfig();
        if (bridge_ == address(0) || maxReleasePerRun_ == 0 || releaseCooldown_ < 5 minutes || staleAfter_ < 1 days) revert BadConfig();
        factory = ILaunchFactory(factory_);
        hook = ILaunchHook(hook_);
        burnEngine = IBurnEngine(burnEngine_);
        maxReleasePerRun = maxReleasePerRun_;
        releaseCooldown = releaseCooldown_;
        staleAfter = staleAfter_;
        owner = owner_;
        operator = operator_;
        bridge = bridge_;
        emit OwnerSet(owner_);
        emit OperatorSet(operator_);
        emit BridgeSet(bridge_);
    }

    /// @dev Accepts the hook's claim payouts and the factory's refunds. Only `claim` credits anything.
    receive() external payable {}

    // ------------------------------------------------------------------ launch

    /// @notice Owner: launch $EQX on Montra. The fee route is forced to this vault; the first buy's coins and any
    ///         unspent HYPE go back to the owner.
    function launch(LaunchParams calldata p) external payable onlyOwner nonReentrant returns (address t, bytes32 id) {
        if (token != address(0)) revert AlreadyBound();
        uint256 before = address(this).balance - msg.value;
        LaunchParams memory q = p;
        q.feeRecipients = new address[](1);
        q.feeRecipients[0] = address(this);
        q.feeShares = new uint16[](1);
        q.feeShares[0] = 10_000;
        (t, id) = factory.launch{value: msg.value}(q);
        _bind(t, id);
        emit Launched(t, id);
        uint256 bought = ILaunchToken(t).balanceOf(address(this));
        if (bought > 0 && !ILaunchToken(t).transfer(msg.sender, bought)) revert SendFailed();
        _send(msg.sender, address(this).balance - before);
    }

    /// @notice Owner: bind a coin already launched on Montra. Its current fee recipient must first make this vault
    ///         the recipient (LaunchHook.updateRecipient); from then on nobody can move it again.
    function enlist(address t) external onlyOwner nonReentrant {
        if (token != address(0)) revert AlreadyBound();
        bytes32 id = ILaunchToken(t).poolId();
        _bind(t, id);
        emit Enlisted(t, id);
    }

    function _bind(address t, bytes32 id) private {
        if (ILaunchToken(t).factory() != address(factory) || ILaunchToken(t).hook() != address(hook)) revert NotRecipient();
        if (hook.recipientOf(id) != address(this)) revert NotRecipient();
        (address c0,,,,) = hook.poolKey(id);
        if (c0 != address(0)) revert BadConfig(); // HYPE-quoted pools only
        token = t;
        poolId = id;
        boundAt = uint64(block.timestamp);
        lastRelease = uint64(block.timestamp);
        burnEngine.bind(t);
    }

    // ------------------------------------------------------------------ fees

    /// @notice Claim $EQX's Montra creator fees into the desk balance. Anyone can call.
    function claim() external nonReentrant returns (uint256 amount) {
        if (token == address(0)) revert NotBound();
        uint256 before = address(this).balance;
        hook.claim(poolId, address(this));
        amount = address(this).balance - before; // what actually arrived, not what the hook reports
        if (amount < MIN_CLAIM) revert Nothing();
        claimed += amount;
        deskBalance += amount;
        emit Claimed(msg.sender, amount);
    }

    /// @notice Operator: send up to `maxReleasePerRun` of the desk balance to the bridge wallet, at most once per
    ///         `releaseCooldown`.
    function release(uint256 amount) external nonReentrant {
        if (msg.sender != operator) revert NotOperator();
        if (amount == 0) revert Nothing();
        if (amount > deskBalance || amount > maxReleasePerRun) revert TooMuch();
        if (releases > 0 && block.timestamp < uint256(lastRelease) + releaseCooldown) revert TooSoon();
        deskBalance -= amount;
        released += amount;
        releases += 1;
        lastRelease = uint64(block.timestamp);
        _send(bridge, amount);
        emit Released(bridge, amount);
    }

    /// @notice If the operator has released nothing for `staleAfter`, anyone can route the unreleased desk balance
    ///         to the BurnEngine. Nothing can be taken out this way.
    function fallbackBurn() external nonReentrant returns (uint256 amount) {
        if (token == address(0)) revert NotBound();
        if (block.timestamp < uint256(lastRelease) + staleAfter) revert NotStale();
        amount = deskBalance;
        if (amount == 0) revert Nothing();
        deskBalance = 0;
        toBurn += amount;
        burnEngine.fund{value: amount}();
        emit FallbackBurn(msg.sender, amount);
    }

    // ------------------------------------------------------------------ views

    /// @notice The hook's pending creator fees: a lower bound on what a claim collects (a graduated pool's claim
    ///         also pays out harvested LP-line HYPE). `claim` credits what actually arrives.
    function claimable() external view returns (uint256) {
        if (token == address(0)) return 0;
        return hook.pendingCreator(poolId);
    }

    /// @notice When the operator may next release, and when anyone may fallback-burn.
    function schedule() external view returns (uint256 nextRelease, uint256 fallbackAt) {
        nextRelease = releases == 0 ? boundAt : uint256(lastRelease) + releaseCooldown;
        fallbackAt = uint256(lastRelease) + staleAfter;
    }

    // ------------------------------------------------------------------ admin

    function setOperator(address op) external onlyOwner {
        operator = op;
        emit OperatorSet(op);
    }

    function setBridge(address to) external onlyOwner {
        if (to == address(0)) revert BadConfig();
        bridge = to;
        emit BridgeSet(to);
    }

    function transferOwnership(address to) external onlyOwner {
        if (to == address(0)) revert BadConfig();
        owner = to;
        emit OwnerSet(to);
    }

    function _send(address to, uint256 amount) private {
        if (amount == 0) return;
        (bool ok,) = to.call{value: amount}("");
        if (!ok) revert SendFailed();
    }
}
