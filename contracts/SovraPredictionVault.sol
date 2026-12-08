// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/**
 * @title SovraPredictionVault
 * @notice Modular EVM Binary Prediction Market Vault settled in ERC-20 USDT.
 *         Handles non-standard ERC-20 tokens (like Ethereum Mainnet USDT that do not return bool).
 * @dev    Designed for Polygon PoS / Arbitrum / BSC / Ethereum and their testnets.
 */
interface IERC20 {
    function balanceOf(address account) external view returns (uint256);
    function allowance(address owner, address spender) external view returns (uint256);
}

contract SovraPredictionVault {
    enum Outcome {
        UNRESOLVED,
        YES,
        NO,
        VOID
    }

    struct Market {
        bytes32 questionHash;
        uint64 closesAt;
        Outcome outcome;
        uint256 totalYes;
        uint256 totalNo;
        bool exists;
    }

    address public immutable usdt;
    address public owner;
    address public oracle;
    uint16 public protocolFeeBps = 50; // 0.50%
    uint256 public accruedFees;
    bool public paused;
    uint256 private _locked = 1;

    uint256 public nextMarketId = 1;
    mapping(uint256 => Market) public markets;
    mapping(uint256 => mapping(address => uint256)) public yesStakes;
    mapping(uint256 => mapping(address => uint256)) public noStakes;
    mapping(uint256 => mapping(address => bool)) public claimed;

    event MarketCreated(uint256 indexed marketId, bytes32 questionHash, uint64 closesAt);
    event StakePlaced(uint256 indexed marketId, address indexed trader, bool isYes, uint256 netAmount, uint256 fee);
    event MarketResolved(uint256 indexed marketId, Outcome outcome);
    event PayoutClaimed(uint256 indexed marketId, address indexed trader, uint256 payout);
    event OracleUpdated(address indexed newOracle);
    event FeesWithdrawn(address indexed to, uint256 amount);

    modifier onlyOwner() {
        require(msg.sender == owner, "SOVRA: NOT_OWNER");
        _;
    }

    modifier onlyOracle() {
        require(msg.sender == oracle || msg.sender == owner, "SOVRA: NOT_ORACLE");
        _;
    }

    modifier nonReentrant() {
        require(_locked == 1, "SOVRA: REENTRANT");
        _locked = 2;
        _;
        _locked = 1;
    }

    modifier whenNotPaused() {
        require(!paused, "SOVRA: PAUSED");
        _;
    }

    constructor(address _usdt, address _oracle) {
        require(_usdt != address(0), "SOVRA: ZERO_TOKEN");
        usdt = _usdt;
        owner = msg.sender;
        oracle = _oracle == address(0) ? msg.sender : _oracle;
    }

    function createMarket(bytes32 questionHash, uint64 closesAt) external onlyOracle returns (uint256 marketId) {
        require(closesAt > block.timestamp + 5 minutes, "SOVRA: INVALID_CLOSE");
        marketId = nextMarketId++;
        markets[marketId] = Market({
            questionHash: questionHash,
            closesAt: closesAt,
            outcome: Outcome.UNRESOLVED,
            totalYes: 0,
            totalNo: 0,
            exists: true
        });
        emit MarketCreated(marketId, questionHash, closesAt);
    }

    /**
     * @notice Place a YES or NO position using ERC-20 USDT (requires prior approve).
     */
    function placeStake(uint256 marketId, bool isYes, uint256 amount) external nonReentrant whenNotPaused {
        Market storage m = markets[marketId];
        require(m.exists, "SOVRA: UNKNOWN_MARKET");
        require(m.outcome == Outcome.UNRESOLVED, "SOVRA: RESOLVED");
        require(block.timestamp < m.closesAt, "SOVRA: CLOSED");
        require(amount > 0, "SOVRA: ZERO_AMOUNT");

        _safeTransferFrom(usdt, msg.sender, address(this), amount);

        uint256 fee = (amount * protocolFeeBps) / 10_000;
        uint256 netAmount = amount - fee;
        accruedFees += fee;

        if (isYes) {
            yesStakes[marketId][msg.sender] += netAmount;
            m.totalYes += netAmount;
        } else {
            noStakes[marketId][msg.sender] += netAmount;
            m.totalNo += netAmount;
        }

        emit StakePlaced(marketId, msg.sender, isYes, netAmount, fee);
    }

    /**
     * @notice Resolve a market to YES, NO, or VOID (refunds stakes).
     */
    function resolveMarket(uint256 marketId, Outcome outcome) external onlyOracle {
        Market storage m = markets[marketId];
        require(m.exists, "SOVRA: UNKNOWN_MARKET");
        require(m.outcome == Outcome.UNRESOLVED, "SOVRA: ALREADY_RESOLVED");
        require(outcome != Outcome.UNRESOLVED, "SOVRA: INVALID_OUTCOME");

        m.outcome = outcome;
        emit MarketResolved(marketId, outcome);
    }

    /**
     * @notice Claim proportional pari-mutuel USDT payout or full refund on VOID.
     */
    function claim(uint256 marketId) external nonReentrant {
        Market storage m = markets[marketId];
        require(m.exists && m.outcome != Outcome.UNRESOLVED, "SOVRA: NOT_RESOLVED");
        require(!claimed[marketId][msg.sender], "SOVRA: ALREADY_CLAIMED");

        claimed[marketId][msg.sender] = true;
        uint256 payout = 0;

        if (m.outcome == Outcome.VOID) {
            payout = yesStakes[marketId][msg.sender] + noStakes[marketId][msg.sender];
        } else if (m.outcome == Outcome.YES) {
            uint256 userStake = yesStakes[marketId][msg.sender];
            if (userStake > 0 && m.totalYes > 0) {
                payout = (userStake * (m.totalYes + m.totalNo)) / m.totalYes;
            }
        } else if (m.outcome == Outcome.NO) {
            uint256 userStake = noStakes[marketId][msg.sender];
            if (userStake > 0 && m.totalNo > 0) {
                payout = (userStake * (m.totalYes + m.totalNo)) / m.totalNo;
            }
        }

        require(payout > 0, "SOVRA: NOTHING_TO_CLAIM");
        _safeTransfer(usdt, msg.sender, payout);
        emit PayoutClaimed(marketId, msg.sender, payout);
    }

    function setOracle(address newOracle) external onlyOwner {
        require(newOracle != address(0), "SOVRA: ZERO_ORACLE");
        oracle = newOracle;
        emit OracleUpdated(newOracle);
    }

    function setFeeBps(uint16 newFeeBps) external onlyOwner {
        require(newFeeBps <= 300, "SOVRA: FEE_TOO_HIGH");
        protocolFeeBps = newFeeBps;
    }

    function setPaused(bool _paused) external onlyOwner {
        paused = _paused;
    }

    function withdrawFees(address to) external onlyOwner nonReentrant {
        require(to != address(0), "SOVRA: ZERO_TO");
        uint256 amt = accruedFees;
        require(amt > 0, "SOVRA: NO_FEES");
        accruedFees = 0;
        _safeTransfer(usdt, to, amt);
        emit FeesWithdrawn(to, amt);
    }

    // --- Safe low-level ERC-20 helpers compatible with Mainnet USDT ---

    function _safeTransfer(address token, address to, uint256 value) private {
        (bool ok, bytes memory data) = token.call(abi.encodeWithSelector(0xa9059cbb, to, value));
        require(ok && (data.length == 0 || abi.decode(data, (bool))), "SOVRA: TRANSFER_FAILED");
    }

    function _safeTransferFrom(address token, address from, address to, uint256 value) private {
        (bool ok, bytes memory data) = token.call(abi.encodeWithSelector(0x23b872dd, from, to, value));
        require(ok && (data.length == 0 || abi.decode(data, (bool))), "SOVRA: TRANSFER_FROM_FAILED");
    }
}
