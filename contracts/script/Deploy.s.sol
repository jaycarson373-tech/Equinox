// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {Script, console2} from "forge-std/Script.sol";
import {BurnEngine} from "../src/BurnEngine.sol";
import {EquinoxFeeVault} from "../src/EquinoxFeeVault.sol";

/// forge script script/Deploy.s.sol --rpc-url elysium --broadcast --account <keystore-name> --sender <its address>
/// No key ever goes in this repository: sign with a Foundry keystore or a hardware wallet.
/// Env (all public addresses): EQX_OWNER, EQX_OPERATOR, EQX_BRIDGE (the pipeline's Elysium bridge wallet),
///   optional EQX_BURN_MAX_PER_RUN (wei, default 25 HYPE), EQX_BURN_COOLDOWN (s, 3600), EQX_BURN_STALE (s, 86400),
///   EQX_RELEASE_MAX_PER_RUN (wei, default 50 HYPE), EQX_RELEASE_COOLDOWN (s, 3600), EQX_RELEASE_STALE (s, 7 days).
/// The engine trusts exactly one vault to bind $EQX: the vault's address is predicted from the deployer's nonce
/// and checked after deployment, so the two contracts are wired to each other with no admin step.
contract Deploy is Script {
    address constant POOL_MANAGER = 0xE2e105d3F7209A9DA11f83cCf3E7398a753823F1; // Elysium Uniswap v4
    address constant MONTRA_FACTORY = 0x38D3ef3A06D18fA3286Fb5dEAfe611be725fcD15;
    address constant MONTRA_HOOK = 0x6b1216A40B65c83e9c9e18a562C446697B8cf8EC;

    function run() external returns (BurnEngine engine, EquinoxFeeVault vault) {
        require(block.chainid == 99901, "not Elysium");
        address owner = vm.envAddress("EQX_OWNER");
        address operator = vm.envAddress("EQX_OPERATOR");
        address bridge = vm.envAddress("EQX_BRIDGE");
        vm.startBroadcast();
        (, address deployer,) = vm.readCallers();
        address predicted = vm.computeCreateAddress(deployer, vm.getNonce(deployer) + 1);
        engine = new BurnEngine(
            POOL_MANAGER, MONTRA_FACTORY, MONTRA_HOOK, predicted, owner, operator,
            vm.envOr("EQX_BURN_MAX_PER_RUN", uint256(25 ether)), vm.envOr("EQX_BURN_COOLDOWN", uint256(1 hours)),
            vm.envOr("EQX_BURN_STALE", uint256(1 days))
        );
        vault = new EquinoxFeeVault(
            MONTRA_FACTORY, MONTRA_HOOK, address(engine), owner, operator, bridge,
            vm.envOr("EQX_RELEASE_MAX_PER_RUN", uint256(50 ether)), vm.envOr("EQX_RELEASE_COOLDOWN", uint256(1 hours)),
            vm.envOr("EQX_RELEASE_STALE", uint256(7 days))
        );
        vm.stopBroadcast();
        require(address(vault) == predicted && engine.vault() == address(vault), "vault address mismatch");
        console2.log("BurnEngine", address(engine));
        console2.log("EquinoxFeeVault", address(vault));
        console2.log("deploy block", block.number);
        console2.log("Next: EquinoxFeeVault.launch(...) from the owner, then set the addresses in config/elysium.json");
    }
}
