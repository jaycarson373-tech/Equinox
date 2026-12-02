// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

interface IERC20 {
    function balanceOf(address) external view returns (uint256);
    function transfer(address to, uint256 value) external returns (bool);
    function transferFrom(address from, address to, uint256 value) external returns (bool);
    function decimals() external view returns (uint8);
}

/// @title Equinox Vault
/// @notice Market-neutral yield vault on Elysium.
///
///   Deposit USDC and receive EQS shares at the current NAV. The strategy runs delta-neutral
///   trades on stock, commodity and FX perps across perp DEXes (funding gaps and price gaps
///   between venues). Profit raises NAV, so every share is worth more USDC over time.
///   Redeem any time: instantly from the cash buffer, or through the queue when the buffer
///   is empty.
///
///   No fees. Nobody can withdraw depositors' USDC except depositors redeeming their shares.
///   The strategy wallet can only send USDC to the custody address and report the value of
///   what it holds, within a capped move per report.
contract EquinoxVault {
    // ---------------------------------------------------------------- share token (EQS)
    string public constant name = "Equinox Share";
    string public constant symbol = "EQS";
    uint8 public immutable decimals;
    uint256 public totalSupply;
    mapping(address => uint256) public balanceOf;
    mapping(address => mapping(address => uint256)) public allowance;

    event Transfer(address indexed from, address indexed to, uint256 value);
    event Approval(address indexed owner, address indexed spender, uint256 value);

    // ---------------------------------------------------------------- vault state
    IERC20 public immutable asset; // USDC on Elysium
    uint256 private immutable _offset; // virtual shares/assets, blunts the first-deposit attack

    address public owner;
    address public strategist; // the strategy wallet
    address public custody; // where deployed USDC goes (the strategy's bridge / deposit address)
    address public pendingCustody;
    uint256 public pendingCustodyAt;

    uint256 public deployedValue; // USDC value of everything the strategy holds off this contract
    uint256 public lastReport;
    uint256 public depositCap; // max total assets, raised as the strategy proves itself
    bool public depositsPaused;

    uint256 public constant MIN_DEPOSIT_UNITS = 10; // 10 USDC
    uint256 public constant MAX_REPORT_MOVE_BPS = 100; // a report can move deployed value by at most 1%
    uint256 public constant MIN_REPORT_INTERVAL = 1 hours;
    uint256 public constant BUFFER_BPS = 1000; // 10% of assets always stays here as cash
    uint256 public constant CUSTODY_DELAY = 2 days;

    struct Request {
        address owner;
        uint256 shares;
    }
    Request[] public queue;
    uint256 public queueHead;
    uint256 public queuedShares; // shares held by the vault for queued redemptions

    uint256 private _locked = 1;

    event Deposit(address indexed caller, address indexed receiver, uint256 assets, uint256 shares);
    event Redeem(address indexed owner, address indexed receiver, uint256 shares, uint256 assets);
    event RedeemQueued(uint256 indexed id, address indexed owner, uint256 shares);
    event RedeemCancelled(uint256 indexed id, address indexed owner, uint256 shares);
    event Deployed(uint256 amount, uint256 deployedValue);
    event Returned(uint256 amount, uint256 deployedValue);
    event ValueReported(uint256 deployedValue, uint256 totalAssets, uint256 pricePerShare);
    event CustodyProposed(address custody, uint256 activeAt);
    event CustodySet(address custody);
    event StrategistSet(address strategist);
    event DepositCapSet(uint256 cap);
    event DepositsPaused(bool paused);
    event OwnershipTransferred(address previousOwner, address newOwner);

    error NotOwner();
    error NotStrategist();
    error Reentrancy();
    error Paused();
    error TooSmall();
    error CapReached();
    error InsufficientBuffer();
    error ReportTooBig();
    error ReportTooSoon();
    error NoCustody();
    error CustodyNotReady();
    error InsufficientBalance();
    error InsufficientAllowance();
    error NotYourRequest();
    error ZeroAddress();
    error TransferFailed();

    modifier nonReentrant() {
        if (_locked != 1) revert Reentrancy();
        _locked = 2;
        _;
        _locked = 1;
    }

    modifier onlyOwner() {
        if (msg.sender != owner) revert NotOwner();
        _;
    }

    modifier onlyStrategist() {
        if (msg.sender != strategist) revert NotStrategist();
        _;
    }

    constructor(IERC20 asset_, address strategist_, uint256 depositCap_) {
        asset = asset_;
        uint8 d = asset_.decimals();
        decimals = d;
        _offset = 10 ** d;
        owner = msg.sender;
        strategist = strategist_;
        depositCap = depositCap_;
        emit OwnershipTransferred(address(0), msg.sender);
        emit StrategistSet(strategist_);
        emit DepositCapSet(depositCap_);
    }

    // ---------------------------------------------------------------- views

    function idle() public view returns (uint256) {
        return asset.balanceOf(address(this));
    }

    function totalAssets() public view returns (uint256) {
        return idle() + deployedValue;
    }

    function convertToShares(uint256 assets) public view returns (uint256) {
        return (assets * (totalSupply + _offset)) / (totalAssets() + _offset);
    }

    function convertToAssets(uint256 shares) public view returns (uint256) {
        return (shares * (totalAssets() + _offset)) / (totalSupply + _offset);
    }

    /// @notice USDC value of one whole share, in USDC base units.
    function pricePerShare() public view returns (uint256) {
        return convertToAssets(10 ** decimals);
    }

    /// @notice Cash available for instant redemptions (queued requests are paid first).
    function instantLiquidity() public view returns (uint256) {
        uint256 owed = convertToAssets(queuedShares);
        uint256 cash = idle();
        return cash > owed ? cash - owed : 0;
    }

    function queueLength() external view returns (uint256) {
        return queue.length - queueHead;
    }

    // ---------------------------------------------------------------- deposit / redeem

    function deposit(uint256 assets, address receiver) external nonReentrant returns (uint256 shares) {
        if (depositsPaused) revert Paused();
        if (receiver == address(0)) revert ZeroAddress();
        if (assets < MIN_DEPOSIT_UNITS * 10 ** decimals) revert TooSmall();
        if (totalAssets() + assets > depositCap) revert CapReached();
        shares = convertToShares(assets);
        if (shares == 0) revert TooSmall();
        _pull(msg.sender, assets);
        _mint(receiver, shares);
        emit Deposit(msg.sender, receiver, assets, shares);
    }

    /// @notice Redeem now from the cash buffer.
    function redeem(uint256 shares, address receiver) external nonReentrant returns (uint256 assets) {
        if (receiver == address(0)) revert ZeroAddress();
        assets = convertToAssets(shares);
        if (assets == 0) revert TooSmall();
        if (assets > instantLiquidity()) revert InsufficientBuffer();
        _burn(msg.sender, shares);
        _send(receiver, assets);
        emit Redeem(msg.sender, receiver, shares, assets);
    }

    /// @notice Join the redemption queue. Shares are held by the vault and paid at the NAV
    ///         on the day they're processed. Cancel any time before then.
    function requestRedeem(uint256 shares) external nonReentrant returns (uint256 id) {
        if (shares == 0) revert TooSmall();
        _transfer(msg.sender, address(this), shares);
        queuedShares += shares;
        id = queue.length;
        queue.push(Request(msg.sender, shares));
        emit RedeemQueued(id, msg.sender, shares);
    }

    function cancelRedeem(uint256 id) external nonReentrant {
        Request storage r = queue[id];
        if (r.owner != msg.sender) revert NotYourRequest();
        uint256 shares = r.shares;
        if (shares == 0) revert TooSmall();
        r.shares = 0;
        queuedShares -= shares;
        _transfer(address(this), msg.sender, shares);
        emit RedeemCancelled(id, msg.sender, shares);
    }

    /// @notice Pay queued redemptions in order, as far as the cash allows. Anyone can call it.
    function processQueue(uint256 maxCount) external nonReentrant returns (uint256 paid) {
        uint256 i = queueHead;
        uint256 end = queue.length;
        while (i < end && paid < maxCount) {
            Request storage r = queue[i];
            uint256 shares = r.shares;
            if (shares != 0) {
                uint256 assets = convertToAssets(shares);
                if (assets > idle()) break;
                address to = r.owner;
                r.shares = 0;
                queuedShares -= shares;
                _burn(address(this), shares);
                _send(to, assets);
                emit Redeem(to, to, shares, assets);
                paid++;
            }
            i++;
        }
        queueHead = i;
    }

    // ---------------------------------------------------------------- strategy

    /// @notice Send idle USDC to the custody address for the strategy. 10% of assets always
    ///         stays here for instant redemptions.
    function deploy(uint256 amount) external onlyStrategist nonReentrant {
        if (custody == address(0)) revert NoCustody();
        uint256 keep = (totalAssets() * BUFFER_BPS) / 10_000 + convertToAssets(queuedShares);
        if (idle() < amount + keep) revert InsufficientBuffer();
        deployedValue += amount;
        _send(custody, amount);
        emit Deployed(amount, deployedValue);
    }

    /// @notice Bring USDC back from the strategy.
    function returnCapital(uint256 amount) external onlyStrategist nonReentrant {
        _pull(msg.sender, amount);
        deployedValue = amount > deployedValue ? 0 : deployedValue - amount;
        emit Returned(amount, deployedValue);
    }

    /// @notice Report what the strategy's positions are worth now. Capped at a 1% move per
    ///         report and one report an hour, so a bad report can't reprice the vault.
    function reportValue(uint256 newDeployedValue) external onlyStrategist {
        if (block.timestamp < lastReport + MIN_REPORT_INTERVAL) revert ReportTooSoon();
        uint256 cur = deployedValue;
        uint256 diff = newDeployedValue > cur ? newDeployedValue - cur : cur - newDeployedValue;
        if (cur == 0 ? newDeployedValue != 0 : diff * 10_000 > cur * MAX_REPORT_MOVE_BPS) revert ReportTooBig();
        deployedValue = newDeployedValue;
        lastReport = block.timestamp;
        emit ValueReported(newDeployedValue, totalAssets(), pricePerShare());
    }

    // ---------------------------------------------------------------- owner

    /// @notice Changing where deployed USDC goes takes 2 days, so depositors can see it coming.
    function proposeCustody(address custody_) external onlyOwner {
        if (custody_ == address(0)) revert ZeroAddress();
        pendingCustody = custody_;
        pendingCustodyAt = custody == address(0) ? block.timestamp : block.timestamp + CUSTODY_DELAY;
        emit CustodyProposed(custody_, pendingCustodyAt);
    }

    function acceptCustody() external onlyOwner {
        if (pendingCustody == address(0) || block.timestamp < pendingCustodyAt) revert CustodyNotReady();
        custody = pendingCustody;
        pendingCustody = address(0);
        emit CustodySet(custody);
    }

    function setStrategist(address s) external onlyOwner {
        strategist = s;
        emit StrategistSet(s);
    }

    function setDepositCap(uint256 cap) external onlyOwner {
        depositCap = cap;
        emit DepositCapSet(cap);
    }

    function setDepositsPaused(bool p) external onlyOwner {
        depositsPaused = p;
        emit DepositsPaused(p);
    }

    function transferOwnership(address newOwner) external onlyOwner {
        emit OwnershipTransferred(owner, newOwner);
        owner = newOwner;
    }

    // ---------------------------------------------------------------- ERC-20 for EQS

    function transfer(address to, uint256 value) external returns (bool) {
        _transfer(msg.sender, to, value);
        return true;
    }

    function approve(address spender, uint256 value) external returns (bool) {
        allowance[msg.sender][spender] = value;
        emit Approval(msg.sender, spender, value);
        return true;
    }

    function transferFrom(address from, address to, uint256 value) external returns (bool) {
        uint256 a = allowance[from][msg.sender];
        if (a != type(uint256).max) {
            if (a < value) revert InsufficientAllowance();
            allowance[from][msg.sender] = a - value;
        }
        _transfer(from, to, value);
        return true;
    }

    // ---------------------------------------------------------------- internals

    function _transfer(address from, address to, uint256 value) internal {
        if (to == address(0)) revert ZeroAddress();
        uint256 b = balanceOf[from];
        if (b < value) revert InsufficientBalance();
        unchecked {
            balanceOf[from] = b - value;
            balanceOf[to] += value;
        }
        emit Transfer(from, to, value);
    }

    function _mint(address to, uint256 value) internal {
        totalSupply += value;
        balanceOf[to] += value;
        emit Transfer(address(0), to, value);
    }

    function _burn(address from, uint256 value) internal {
        uint256 b = balanceOf[from];
        if (b < value) revert InsufficientBalance();
        unchecked {
            balanceOf[from] = b - value;
            totalSupply -= value;
        }
        emit Transfer(from, address(0), value);
    }

    function _pull(address from, uint256 value) internal {
        if (!asset.transferFrom(from, address(this), value)) revert TransferFailed();
    }

    function _send(address to, uint256 value) internal {
        if (!asset.transfer(to, value)) revert TransferFailed();
    }
}
