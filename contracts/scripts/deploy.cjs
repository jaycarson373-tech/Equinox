// Deploys the Equinox vault.
//   USDC        USDC address on Elysium (required on mainnet)
//   STRATEGIST  strategy wallet address (defaults to the deployer)
//   CUSTODY     where deployed USDC goes (optional; proposeCustody is instant the first time)
//   CAP_USDC    deposit cap in whole USDC (default 50000)
//   LOCAL_DEMO=1  local chain only: deploy a mock USDC and fund test wallets
const { ethers, network } = require("hardhat");
async function main() {
  const [deployer] = await ethers.getSigners();
  let usdc = process.env.USDC;
  if (process.env.LOCAL_DEMO === "1") {
    if (network.name === "elysium") throw Error("LOCAL_DEMO is for a local chain only.");
    const m = await (await ethers.getContractFactory("MockUSDC")).deploy();
    usdc = await m.getAddress();
    for (const s of await ethers.getSigners()) await (await m.mint(s.address, 1_000_000n * 10n ** 6n)).wait();
  }
  if (!usdc) throw Error("Set USDC to the Elysium USDC address.");
  const cap = BigInt(process.env.CAP_USDC || "50000") * 10n ** 6n;
  const strategist = process.env.STRATEGIST || deployer.address;
  const v = await (await ethers.getContractFactory("EquinoxVault")).deploy(usdc, strategist, cap);
  const rc = await v.deploymentTransaction().wait();
  const addr = await v.getAddress();
  console.log(`EquinoxVault ${addr} (block ${rc.blockNumber}) · USDC ${usdc} · strategist ${strategist} · cap ${cap / 10n ** 6n} USDC`);
  if (process.env.CUSTODY) {
    await (await v.proposeCustody(process.env.CUSTODY)).wait();
    await (await v.acceptCustody()).wait();
    console.log(`Custody ${process.env.CUSTODY}`);
  }
  console.log(`\nVITE_VAULT_ADDRESS=${addr}\nVITE_VAULT_BLOCK=${rc.blockNumber}`);
}
main().catch((e) => { console.error(e); process.exit(1); });
