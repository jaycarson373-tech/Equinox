const { expect } = require("chai");
const { ethers, network } = require("hardhat");

const U = (n) => BigInt(Math.round(n * 1e6));
const hour = async (h = 1) => { await network.provider.send("evm_increaseTime", [h * 3600 + 1]); await network.provider.send("evm_mine"); };

async function setup(cap = U(10_000_000)) {
  const [owner, strategist, alice, bob, custody, eve] = await ethers.getSigners();
  const usdc = await (await ethers.getContractFactory("MockUSDC")).deploy();
  const vault = await (await ethers.getContractFactory("EquinoxVault")).deploy(await usdc.getAddress(), strategist.address, cap);
  for (const s of [alice, bob, strategist, eve]) {
    await usdc.mint(s.address, U(1_000_000));
    await usdc.connect(s).approve(await vault.getAddress(), ethers.MaxUint256);
  }
  await vault.proposeCustody(custody.address);
  await vault.acceptCustody();
  await usdc.connect(custody).approve(await vault.getAddress(), ethers.MaxUint256);
  return { usdc, vault, owner, strategist, alice, bob, custody, eve };
}

describe("EquinoxVault", () => {
  it("mints shares 1:1 at the start and prices them at NAV", async () => {
    const { vault, alice } = await setup();
    await vault.connect(alice).deposit(U(1000), alice.address);
    expect(await vault.balanceOf(alice.address)).to.equal(U(1000));
    expect(await vault.pricePerShare()).to.equal(U(1));
    expect(await vault.totalAssets()).to.equal(U(1000));
  });

  it("rejects tiny deposits, deposits over the cap, and paused deposits", async () => {
    const { vault, owner, alice } = await setup(U(5000));
    await expect(vault.connect(alice).deposit(U(9), alice.address)).to.be.revertedWithCustomError(vault, "TooSmall");
    await expect(vault.connect(alice).deposit(U(6000), alice.address)).to.be.revertedWithCustomError(vault, "CapReached");
    await vault.connect(owner).setDepositsPaused(true);
    await expect(vault.connect(alice).deposit(U(100), alice.address)).to.be.revertedWithCustomError(vault, "Paused");
  });

  it("profit reported by the strategy raises every share's value", async () => {
    const { vault, strategist, alice, bob } = await setup();
    await vault.connect(alice).deposit(U(10_000), alice.address);
    await vault.connect(strategist).deploy(U(8000));
    await hour();
    await vault.connect(strategist).reportValue(U(8080)); // +1%
    expect(await vault.totalAssets()).to.equal(U(10_080));
    expect(await vault.pricePerShare()).to.be.closeTo(U(1.008), 1n);
    await vault.connect(bob).deposit(U(1008), bob.address);
    expect(await vault.balanceOf(bob.address)).to.be.closeTo(U(1000), U(0.01));
  });

  it("caps each report at a 1% move and one report an hour", async () => {
    const { vault, strategist, alice } = await setup();
    await vault.connect(alice).deposit(U(10_000), alice.address);
    await vault.connect(strategist).deploy(U(8000));
    await hour();
    await expect(vault.connect(strategist).reportValue(U(8100))).to.be.revertedWithCustomError(vault, "ReportTooBig");
    await expect(vault.connect(strategist).reportValue(U(7900))).to.be.revertedWithCustomError(vault, "ReportTooBig");
    await vault.connect(strategist).reportValue(U(8079));
    await expect(vault.connect(strategist).reportValue(U(8080))).to.be.revertedWithCustomError(vault, "ReportTooSoon");
  });

  it("always keeps a 10% cash buffer", async () => {
    const { vault, strategist, alice } = await setup();
    await vault.connect(alice).deposit(U(10_000), alice.address);
    await expect(vault.connect(strategist).deploy(U(9001))).to.be.revertedWithCustomError(vault, "InsufficientBuffer");
    await vault.connect(strategist).deploy(U(9000));
    expect(await vault.idle()).to.equal(U(1000));
  });

  it("redeems instantly from the buffer at NAV", async () => {
    const { vault, usdc, alice } = await setup();
    await vault.connect(alice).deposit(U(1000), alice.address);
    const before = await usdc.balanceOf(alice.address);
    await vault.connect(alice).redeem(U(400), alice.address);
    expect((await usdc.balanceOf(alice.address)) - before).to.equal(U(400));
    expect(await vault.balanceOf(alice.address)).to.equal(U(600));
  });

  it("queues redemptions the buffer can't cover and pays them in order at NAV", async () => {
    const { vault, usdc, strategist, alice, bob } = await setup();
    await vault.connect(alice).deposit(U(5000), alice.address);
    await vault.connect(bob).deposit(U(5000), bob.address);
    await vault.connect(strategist).deploy(U(9000));
    await expect(vault.connect(alice).redeem(U(3000), alice.address)).to.be.revertedWithCustomError(vault, "InsufficientBuffer");
    await vault.connect(alice).requestRedeem(U(3000));
    await vault.connect(bob).requestRedeem(U(2000));
    expect(await vault.queueLength()).to.equal(2n);
    await vault.connect(strategist).returnCapital(U(5000));
    const a0 = await usdc.balanceOf(alice.address), b0 = await usdc.balanceOf(bob.address);
    await vault.processQueue(10);
    expect((await usdc.balanceOf(alice.address)) - a0).to.equal(U(3000));
    expect((await usdc.balanceOf(bob.address)) - b0).to.equal(U(2000));
    expect(await vault.queueLength()).to.equal(0n);
    expect(await vault.queuedShares()).to.equal(0n);
  });

  it("queued requests can be cancelled and get their shares back", async () => {
    const { vault, alice, bob } = await setup();
    await vault.connect(alice).deposit(U(1000), alice.address);
    await vault.connect(alice).requestRedeem(U(500));
    await expect(vault.connect(bob).cancelRedeem(0)).to.be.revertedWithCustomError(vault, "NotYourRequest");
    await vault.connect(alice).cancelRedeem(0);
    expect(await vault.balanceOf(alice.address)).to.equal(U(1000));
  });

  it("instant redemptions can't jump the queue", async () => {
    const { vault, strategist, alice, bob } = await setup();
    await vault.connect(alice).deposit(U(5000), alice.address);
    await vault.connect(bob).deposit(U(5000), bob.address);
    await vault.connect(strategist).deploy(U(9000));
    await vault.connect(alice).requestRedeem(U(1000)); // takes all the cash
    await expect(vault.connect(bob).redeem(U(100), bob.address)).to.be.revertedWithCustomError(vault, "InsufficientBuffer");
  });

  it("only the strategist moves capital, and only to custody", async () => {
    const { vault, usdc, alice, eve, custody } = await setup();
    await vault.connect(alice).deposit(U(1000), alice.address);
    await expect(vault.connect(eve).deploy(U(100))).to.be.revertedWithCustomError(vault, "NotStrategist");
    await expect(vault.connect(eve).reportValue(0)).to.be.revertedWithCustomError(vault, "NotStrategist");
    const fns = vault.interface.fragments.filter((f) => f.type === "function").map((f) => f.name);
    expect(fns.some((n) => /withdraw|sweep|rescue|skim/i.test(n))).to.equal(false);
    expect(await usdc.balanceOf(custody.address)).to.equal(0n);
  });

  it("changing custody takes two days", async () => {
    const { vault, owner, eve } = await setup();
    await vault.connect(owner).proposeCustody(eve.address);
    await expect(vault.connect(owner).acceptCustody()).to.be.revertedWithCustomError(vault, "CustodyNotReady");
    await hour(48);
    await vault.connect(owner).acceptCustody();
    expect(await vault.custody()).to.equal(eve.address);
  });

  it("blunts the first-depositor donation attack", async () => {
    const { vault, usdc, alice, eve } = await setup();
    await vault.connect(eve).deposit(U(10), eve.address);
    await usdc.connect(eve).transfer(await vault.getAddress(), U(100_000)); // donation to inflate the price
    await vault.connect(alice).deposit(U(1000), alice.address);
    await vault.connect(alice).redeem(await vault.balanceOf(alice.address), alice.address);
    // Alice still gets back nearly everything she put in.
    expect(await usdc.balanceOf(alice.address)).to.be.gte(U(1_000_000) - U(1));
  });
});
