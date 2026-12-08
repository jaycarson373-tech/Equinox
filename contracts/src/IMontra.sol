// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

/// Montra (Elysium, chainId 99901) launch interfaces, as the live contracts expose them.
/// Verified against on-chain bytecode (selectors present in the implementations):
///   LaunchFactory proxy 0x38d3ef3a06d18fa3286fb5deafe611be725fcd15 (UUPS, impl 0x54b5b723...f63840):
///     launch(LaunchParams) 0x579ba2d5, configCount() 0xa0620634, getConfig(uint256) 0xa81b2f8d
///   LaunchHook 0x6b1216a40b65c83e9c9e18a562c446697b8cf8ec:
///     claim(bytes32,address) 0x96c144f0, recipientOf(bytes32) 0xb8b56760,
///     updateRecipient(bytes32,address) 0x321ac0ef, pendingCreator(bytes32) 0x61e512f6, poolKey(bytes32) 0xca266dfe
/// The fork tests exercise every one of these against live state.
struct Socials { string telegram; string twitter; string discord; string website; string extra; }
struct Profile { string logo; string description; Socials socials; }
struct Permit { uint256 deadline; uint8 v; bytes32 r; bytes32 s; }
struct LaunchParams {
    string name;
    string symbol;
    string metadataURI;
    Profile profile;
    uint256 configId;
    uint256 supply;
    bytes32 salt;
    address[] feeRecipients;
    uint16[] feeShares;
    uint256 firstBuyAmount;
    uint256 firstBuyMinOut;
    Permit permit;
}

interface ILaunchFactory {
    function launch(LaunchParams calldata p) external payable returns (address token, bytes32 poolId);
}

interface ILaunchHook {
    function claim(bytes32 poolId, address to) external returns (uint256);
    function recipientOf(bytes32 poolId) external view returns (address);
    function updateRecipient(bytes32 poolId, address to) external;
    function pendingCreator(bytes32 poolId) external view returns (uint256);
    function poolKey(bytes32 poolId) external view returns (address, address, uint24, int24, address);
}

interface ILaunchToken {
    function creator() external view returns (address);
    function hook() external view returns (address);
    function poolId() external view returns (bytes32);
    function factory() external view returns (address);
    function balanceOf(address) external view returns (uint256);
    function transfer(address, uint256) external returns (bool);
}
