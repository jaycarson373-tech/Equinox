// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {Test} from "forge-std/Test.sol";
import {IPoolManager} from "v4-core/src/interfaces/IPoolManager.sol";
import {PoolKey} from "v4-core/src/types/PoolKey.sol";
import {Currency} from "v4-core/src/types/Currency.sol";
import {IHooks} from "v4-core/src/interfaces/IHooks.sol";
import {EquinoxFeeVault} from "../src/EquinoxFeeVault.sol";
import {BurnEngine} from "../src/BurnEngine.sol";
import {LaunchParams, Profile, Socials, Permit, ILaunchHook, ILaunchToken} from "../src/IMontra.sol";
import {TestRouter} from "./TestRouter.sol";

interface IERC20b {
    function balanceOf(address) external view returns (uint256);
    function approve(address, uint256) external returns (bool);
}

/// Runs against live Elysium state: the real Montra factory and hook, the real Uniswap v4 PoolManager, and a real
/// graduated Montra coin (HERMES) for the enlist path. `forge test` (ELYSIUM_RPC overrides the endpoint).
contract EquinoxElysiumForkTest is Test {
    address constant MANAGER = 0xE2e105d3F7209A9DA11f83cCf3E7398a753823F1;
    address constant FACTORY = 0x38D3ef3A06D18fA3286Fb5dEAfe611be725fcD15;
    address constant HOOK = 0x6b1216A40B65c83e9c9e18a562C446697B8cf8EC;
    address constant HERMES = 0x1de6DC5e51967671Bbc85244A5cE29aeF141B7D9;
    address constant USDC = 0xb47c4C8F73F009CC0C0d3f92B388d13E293F0B65; // a real non-Montra token on Elysium
    address constant DEAD = 0x000000000000000000000000000000000000dEaD;

    EquinoxFeeVault vault;
    BurnEngine engine;
    TestRouter router;
    address owner = makeAddr("owner");
    address op = makeAddr("operator");
    address bridge = makeAddr("bridge");
    address trader = makeAddr("trader");
    address rando = makeAddr("rando");

    function setUp() public {
        vm.createSelectFork(vm.envOr("ELYSIUM_RPC", string("https://rpc.elysium.kinetiq.xyz")));
        (engine, vault) = _deploy();
        router = new TestRouter(IPoolManager(MANAGER));
        vm.deal(owner, 100 ether);
        vm.deal(trader, 10_000 ether);
    }

    /// The deploy script's wiring: the engine trusts the vault's predicted address.
    function _deploy() internal returns (BurnEngine e, EquinoxFeeVault v) {
        address predicted = vm.computeCreateAddress(address(this), vm.getNonce(address(this)) + 1);
        e = new BurnEngine(MANAGER, FACTORY, HOOK, predicted, owner, op, 5 ether, 1 hours, 1 days);
        v = new EquinoxFeeVault(FACTORY, HOOK, address(e), owner, op, bridge, 10 ether, 1 hours, 3 days);
        assertEq(address(v), predicted, "vault at the predicted address");
        assertEq(e.vault(), address(v));
    }

    // ------------------------------------------------------------------ helpers

    function _params(bytes32 salt, uint256 firstBuy) internal pure returns (LaunchParams memory p) {
        p.name = "Equinox Fork";
        p.symbol = "EQXF";
        p.metadataURI = "";
        p.profile = Profile("", "fork test", Socials("", "", "", "", ""));
        p.configId = 2; // 3% total fee, HYPE quote, no early-buy window
        p.supply = 0;
        p.salt = salt;
        p.feeRecipients = new address[](0);
        p.feeShares = new uint16[](0);
        p.firstBuyAmount = firstBuy;
        p.firstBuyMinOut = 0;
        p.permit = Permit(0, 0, bytes32(0), bytes32(0));
    }

    function _launch() internal returns (address token, bytes32 poolId) {
        vm.prank(owner);
        (token, poolId) = vault.launch{value: 1 ether}(_params(keccak256(abi.encode("eqx", block.timestamp)), 1 ether));
    }

    function _key(bytes32 poolId) internal view returns (PoolKey memory) {
        (address c0, address c1, uint24 fee, int24 spacing, address hooks) = ILaunchHook(HOOK).poolKey(poolId);
        return PoolKey(Currency.wrap(c0), Currency.wrap(c1), fee, spacing, IHooks(hooks));
    }

    function _trade(address token, bytes32 poolId, uint256 hypeIn) internal {
        PoolKey memory key = _key(poolId);
        vm.startPrank(trader);
        for (uint256 i = 0; i < 4; i++) router.swapExactIn{value: hypeIn / 4}(key, true, hypeIn / 4, trader);
        uint256 bal = IERC20b(token).balanceOf(trader);
        IERC20b(token).approve(address(router), bal);
        router.swapExactIn(key, false, bal / 3, trader);
        vm.stopPrank();
    }

    // ------------------------------------------------------------------ launch

    function test_launchLocksFeeRouteAndBindsEngine() public {
        (address token, bytes32 poolId) = _launch();
        assertEq(ILaunchHook(HOOK).recipientOf(poolId), address(vault), "vault is the fee recipient");
        assertEq(vault.token(), token);
        assertEq(vault.poolId(), poolId);
        assertEq(engine.token(), token, "engine bound to the same coin");
        assertEq(ILaunchToken(token).creator(), address(vault));
        assertGt(IERC20b(token).balanceOf(owner), 0, "first buy forwarded to the owner");
        assertEq(IERC20b(token).balanceOf(address(vault)), 0);
        assertEq(address(vault).balance, 0, "unspent HYPE refunded");
        // nobody can move the fee route away from the vault, the owner included
        vm.prank(owner);
        vm.expectRevert();
        ILaunchHook(HOOK).updateRecipient(poolId, owner);
        assertEq(ILaunchHook(HOOK).recipientOf(poolId), address(vault));
        // one coin, once
        vm.prank(owner);
        vm.expectRevert(EquinoxFeeVault.AlreadyBound.selector);
        vault.launch{value: 1 ether}(_params(bytes32("again"), 1 ether));
    }

    function test_onlyOwnerLaunches() public {
        vm.deal(rando, 2 ether);
        vm.prank(rando);
        vm.expectRevert(EquinoxFeeVault.NotOwner.selector);
        vault.launch{value: 1 ether}(_params(bytes32("x"), 1 ether));
    }

    function test_engineBindsOnlyFromVault() public {
        (address token,) = _launch();
        vm.prank(rando);
        vm.expectRevert(BurnEngine.NotVault.selector);
        engine.bind(HERMES);
        vm.prank(address(vault));
        vm.expectRevert(BurnEngine.AlreadyBound.selector);
        engine.bind(HERMES);
        assertEq(engine.token(), token);
    }

    // ------------------------------------------------------------------ fees

    function test_claimFundsTheDeskBalance() public {
        vm.expectRevert(EquinoxFeeVault.NotBound.selector);
        vault.claim();
        (address token, bytes32 poolId) = _launch();
        _trade(token, poolId, 40 ether);
        uint256 ready = vault.claimable();
        assertGt(ready, 0.5 ether, "real Montra creator fees accrued");
        vm.prank(rando); // anyone can claim
        uint256 got = vault.claim();
        assertEq(got, ready);
        assertEq(vault.claimed(), got);
        assertEq(vault.deskBalance(), got, "100% of creator fees held for the desk");
        assertEq(address(vault).balance, got);
        vm.expectRevert(EquinoxFeeVault.Nothing.selector);
        vault.claim(); // nothing left
    }

    function test_releaseOnlyOperatorOnlyBridgeCappedAndCooledDown() public {
        (address token, bytes32 poolId) = _launch();
        _trade(token, poolId, 400 ether);
        vault.claim();
        uint256 desk = vault.deskBalance();
        assertGt(desk, 10 ether, "enough to exercise the cap");

        vm.prank(rando);
        vm.expectRevert(EquinoxFeeVault.NotOperator.selector);
        vault.release(1 ether);
        vm.prank(op);
        vm.expectRevert(EquinoxFeeVault.TooMuch.selector);
        vault.release(10 ether + 1);

        vm.prank(op);
        vault.release(10 ether);
        assertEq(bridge.balance, 10 ether, "only to the bridge wallet");
        vm.prank(op);
        vm.expectRevert(EquinoxFeeVault.TooSoon.selector);
        vault.release(1 ether);
        vm.warp(block.timestamp + 1 hours);
        vm.prank(op);
        vault.release(1 ether);
        assertEq(vault.released(), 11 ether);
        assertEq(vault.deskBalance(), desk - 11 ether);
        assertEq(vault.releases(), 2);
        // the owner can re-point the bridge but can't release
        vm.prank(owner);
        vm.expectRevert(EquinoxFeeVault.NotOperator.selector);
        vault.release(1 ether);
    }

    function test_fallbackBurnWhenOperatorSilent() public {
        (address token, bytes32 poolId) = _launch();
        _trade(token, poolId, 40 ether);
        vault.claim();
        uint256 desk = vault.deskBalance();
        vm.expectRevert(EquinoxFeeVault.NotStale.selector);
        vault.fallbackBurn();
        vm.warp(block.timestamp + 3 days);
        vm.prank(rando);
        vault.fallbackBurn();
        assertEq(address(engine).balance, desk, "desk balance moved to the burn, not to the caller");
        assertEq(vault.toBurn(), desk);
        assertEq(rando.balance, 0);
        uint256 deadBefore = IERC20b(token).balanceOf(DEAD);
        vm.prank(op);
        uint256 out = engine.burn(1);
        assertEq(IERC20b(token).balanceOf(DEAD) - deadBefore, out);
    }

    function test_enlistRealHermes() public {
        bytes32 poolId = ILaunchToken(HERMES).poolId();
        address current = ILaunchHook(HOOK).recipientOf(poolId);
        vm.prank(owner);
        vm.expectRevert(EquinoxFeeVault.NotRecipient.selector);
        vault.enlist(HERMES); // not the recipient yet
        vm.prank(current);
        ILaunchHook(HOOK).updateRecipient(poolId, address(vault));
        vm.prank(rando);
        vm.expectRevert(EquinoxFeeVault.NotOwner.selector);
        vault.enlist(HERMES);
        vm.prank(owner);
        vault.enlist(HERMES);
        assertEq(engine.token(), HERMES);
        _trade(HERMES, poolId, 100 ether);
        uint256 ready = vault.claimable();
        assertGt(ready, 0);
        uint256 got = vault.claim();
        // a graduated pool also pays its harvested LP-line HYPE to the recipient, so a claim can exceed pendingCreator
        assertGe(got, ready);
        assertEq(vault.deskBalance(), got);
    }

    // ------------------------------------------------------------------ burn engine

    function test_deskProfitReturnBuysAndBurnsEqx() public {
        (address token, bytes32 poolId) = _launch();
        _trade(token, poolId, 40 ether);
        // the 70% profit share arrives as a plain HYPE transfer (a Relay fill) and is credited
        vm.deal(address(this), 3 ether);
        (bool ok,) = address(engine).call{value: 3 ether}("");
        assertTrue(ok);
        assertEq(engine.funded(), 3 ether);
        uint256 supplyAtDead = IERC20b(token).balanceOf(DEAD);
        vm.prank(op);
        uint256 out = engine.burn(1);
        assertGt(out, 0);
        assertEq(engine.spent(), 3 ether);
        assertEq(engine.burned(), out);
        assertEq(engine.runs(), 1);
        assertEq(address(engine).balance, 0, "all HYPE spent");
        assertEq(IERC20b(token).balanceOf(address(engine)), 0, "engine holds no coins");
        assertEq(IERC20b(token).balanceOf(DEAD) - supplyAtDead, out, "coins at the dead address");
    }

    function test_runCapCooldownAndStrangerFallback() public {
        _launch();
        vm.deal(address(this), 12 ether);
        engine.fund{value: 12 ether}();
        vm.prank(rando);
        vm.expectRevert(BurnEngine.NotAllowed.selector);
        engine.burn(1);
        vm.prank(op);
        engine.burn(1);
        assertEq(address(engine).balance, 7 ether, "only maxPerRun spent");
        vm.prank(op);
        vm.expectRevert(BurnEngine.TooSoon.selector);
        engine.burn(1);
        vm.warp(block.timestamp + 1 hours);
        vm.prank(op);
        engine.burn(1);
        assertEq(address(engine).balance, 2 ether);
        vm.warp(block.timestamp + 1 days);
        vm.prank(rando);
        engine.burn(1);
        assertEq(address(engine).balance, 1.5 ether, "stranger capped at maxPerRun/10");
        assertEq(rando.balance, 0, "the stranger gains nothing");
    }

    function test_minOutProtects() public {
        _launch();
        vm.deal(address(this), 1 ether);
        engine.fund{value: 1 ether}();
        (uint256 amount, bool allowed) = engine.nextRun(op);
        assertTrue(allowed);
        assertEq(amount, 1 ether);
        vm.prank(op);
        vm.expectRevert();
        engine.burn(type(uint256).max);
        assertEq(address(engine).balance, 1 ether, "nothing spent on revert");
    }

    function test_unboundEngineHoldsButCannotSpend() public {
        vm.deal(address(this), 1 ether);
        engine.fund{value: 1 ether}();
        vm.prank(op);
        vm.expectRevert(BurnEngine.NotBound.selector);
        engine.burn(1);
        (, bool allowed) = engine.nextRun(op);
        assertFalse(allowed);
        _launch();
        vm.prank(op);
        assertGt(engine.burn(1), 0, "held HYPE burns once $EQX is bound");
    }

    function test_refusesNonMontraAndAdminIsNarrow() public {
        vm.expectRevert(BurnEngine.NotMontra.selector);
        engine.poolKeyOf(rando);
        vm.expectRevert();
        engine.poolKeyOf(USDC);
        vm.expectRevert(BurnEngine.Nothing.selector);
        engine.fund{value: 0}();
        vm.prank(rando);
        vm.expectRevert(BurnEngine.NotOwner.selector);
        engine.setOperator(rando);
        vm.prank(owner);
        engine.setOperator(rando);
        assertEq(engine.operator(), rando);
        vm.prank(rando);
        vm.expectRevert(EquinoxFeeVault.NotOwner.selector);
        vault.setBridge(rando);
    }

    function test_constructorGuards() public {
        vm.expectRevert(BurnEngine.BadConfig.selector);
        new BurnEngine(MANAGER, FACTORY, HOOK, address(0), owner, op, 5 ether, 1 hours, 1 days);
        vm.expectRevert(BurnEngine.BadConfig.selector);
        new BurnEngine(MANAGER, FACTORY, HOOK, rando, owner, op, 5 ether, 1 minutes, 1 days);
        vm.expectRevert(EquinoxFeeVault.BadConfig.selector);
        new EquinoxFeeVault(FACTORY, HOOK, address(engine), owner, op, bridge, 10 ether, 1 hours, 1 hours);
    }
}
