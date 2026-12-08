// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {Script, console2} from "forge-std/Script.sol";
import {EquinoxFeeVault} from "../src/EquinoxFeeVault.sol";
import {LaunchParams, Profile, Socials, Permit, ILaunchHook} from "../src/IMontra.sol";

/// Launch $EQX on Montra through the vault (owner only). The vault forces the fee recipient to itself.
/// forge script script/Launch.s.sol --rpc-url elysium --broadcast --account <owner keystore> --sender <owner>
/// Env: EQX_VAULT (deployed vault), optional EQX_FIRST_BUY (wei, default 0), EQX_LOGO (https:// or ipfs://),
///   EQX_DESCRIPTION, EQX_X (https://x.com/...), EQX_SITE (https://...), EQX_SALT (bytes32; default: random-ish).
contract Launch is Script {
    function run() external returns (address token, bytes32 poolId) {
        require(block.chainid == 99901, "not Elysium");
        EquinoxFeeVault vault = EquinoxFeeVault(payable(vm.envAddress("EQX_VAULT")));
        uint256 firstBuy = vm.envOr("EQX_FIRST_BUY", uint256(0));
        LaunchParams memory p;
        p.name = "Equinox";
        p.symbol = "EQX";
        p.metadataURI = "";
        p.profile = Profile(
            vm.envOr("EQX_LOGO", string("")),
            vm.envOr("EQX_DESCRIPTION", string("Every trade funds a market-neutral desk. 70% of its profit buys and burns $EQX.")),
            Socials("", vm.envOr("EQX_X", string("")), "", vm.envOr("EQX_SITE", string("")), "")
        );
        p.configId = 2; // 3% total fee, native HYPE quote, no early-buy window (Montra getConfig(2))
        p.supply = 0;
        p.salt = vm.envOr("EQX_SALT", keccak256(abi.encode(block.number, address(vault))));
        p.feeRecipients = new address[](0); // replaced on chain by [vault], [10000]
        p.feeShares = new uint16[](0);
        p.firstBuyAmount = firstBuy;
        p.firstBuyMinOut = 0;
        p.permit = Permit(0, 0, bytes32(0), bytes32(0));
        vm.startBroadcast();
        (token, poolId) = vault.launch{value: firstBuy}(p);
        vm.stopBroadcast();
        require(ILaunchHook(address(vault.hook())).recipientOf(poolId) == address(vault), "fee route not locked");
        console2.log("$EQX", token);
        console2.logBytes32(poolId);
        console2.log("launch block", block.number);
    }
}
