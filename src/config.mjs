/**
 * SOVRA Configuration & Multi-chain USDT Registry
 * Defaults to Play-Money (SOV Points) + Testnet USDT for safe staging/demo.
 */

export const CONFIG = {
  port: Number(process.env.PORT || 3088),
  host: process.env.HOST || '0.0.0.0',
  adminKey: process.env.SOVRA_ADMIN_KEY || 'sovra-oracle-dev-key',
  defaultNetwork: process.env.SOVRA_DEFAULT_NETWORK || 'amoy',
  startingSovPoints: 10000,
  faucetAmount: 2500,
  faucetCooldownMs: 12 * 60 * 60 * 1000,
  vaultAddresses: {
    evm: process.env.SOVRA_VAULT_EVM || '0x71C7656EC7ab88b098defB751B7401B5f6d8976F',
    trc20: process.env.SOVRA_VAULT_TRC20 || 'TNPeeaaFB7K9cmo4uQpcU32zGK8G1NYqeL'
  },
  contractAddress: process.env.SOVRA_CONTRACT_ADDRESS || ''
};

/**
 * Supported EVM & TRON networks for USDT settlement.
 * Default staging networks are testnets; production operators can switch via env/UI.
 */
export const USDT_NETWORKS = {
  amoy: {
    key: 'amoy',
    name: 'Polygon Amoy Testnet',
    shortName: 'Polygon Amoy',
    kind: 'EVM',
    isTestnet: true,
    chainId: 80002,
    chainIdHex: '0x13882',
    rpcUrl: 'https://rpc-amoy.polygon.technology',
    explorer: 'https://amoy.polygonscan.com',
    nativeCurrency: { name: 'POL', symbol: 'POL', decimals: 18 },
    usdtAddress: '0x41E94Eb019C0762f9Bfcf9Fb1E58725BfB0e7582', // Testnet ERC-20 mock/USDC-style 6-dec token
    usdtDecimals: 6,
    standard: 'ERC-20'
  },
  sepolia: {
    key: 'sepolia',
    name: 'Ethereum Sepolia Testnet',
    shortName: 'Sepolia',
    kind: 'EVM',
    isTestnet: true,
    chainId: 11155111,
    chainIdHex: '0xaa36a7',
    rpcUrl: 'https://ethereum-sepolia-rpc.publicnode.com',
    explorer: 'https://sepolia.etherscan.io',
    nativeCurrency: { name: 'Sepolia ETH', symbol: 'ETH', decimals: 18 },
    usdtAddress: '0x7169D38820dfd117C3FA1f22a697dBA58d90BA06',
    usdtDecimals: 6,
    standard: 'ERC-20'
  },
  bsc_testnet: {
    key: 'bsc_testnet',
    name: 'BNB Smart Chain Testnet',
    shortName: 'BSC Testnet',
    kind: 'EVM',
    isTestnet: true,
    chainId: 97,
    chainIdHex: '0x61',
    rpcUrl: 'https://data-seed-prebsc-1-s1.binance.org:8545',
    explorer: 'https://testnet.bscscan.com',
    nativeCurrency: { name: 'tBNB', symbol: 'tBNB', decimals: 18 },
    usdtAddress: '0x337610d27c682E347C9cD60BD4b3b107C9d34dDd',
    usdtDecimals: 18,
    standard: 'BEP-20'
  },
  polygon: {
    key: 'polygon',
    name: 'Polygon PoS Mainnet',
    shortName: 'Polygon',
    kind: 'EVM',
    isTestnet: false,
    chainId: 137,
    chainIdHex: '0x89',
    rpcUrl: 'https://polygon-rpc.com',
    explorer: 'https://polygonscan.com',
    nativeCurrency: { name: 'POL', symbol: 'POL', decimals: 18 },
    usdtAddress: '0xc2132D05D31c914a87C6611C10748AEb04B58e8F',
    usdtDecimals: 6,
    standard: 'ERC-20'
  },
  arbitrum: {
    key: 'arbitrum',
    name: 'Arbitrum One Mainnet',
    shortName: 'Arbitrum',
    kind: 'EVM',
    isTestnet: false,
    chainId: 42161,
    chainIdHex: '0xa4b1',
    rpcUrl: 'https://arb1.arbitrum.io/rpc',
    explorer: 'https://arbiscan.io',
    nativeCurrency: { name: 'ETH', symbol: 'ETH', decimals: 18 },
    usdtAddress: '0xFd086bC7CD5C481DCC9C85ebE478A1C0b69FCbb9',
    usdtDecimals: 6,
    standard: 'ERC-20'
  },
  bsc: {
    key: 'bsc',
    name: 'BNB Smart Chain Mainnet',
    shortName: 'BSC',
    kind: 'EVM',
    isTestnet: false,
    chainId: 56,
    chainIdHex: '0x38',
    rpcUrl: 'https://bsc-dataseed.binance.org',
    explorer: 'https://bscscan.com',
    nativeCurrency: { name: 'BNB', symbol: 'BNB', decimals: 18 },
    usdtAddress: '0x55d398326f99059fF775485246999027B3197955',
    usdtDecimals: 18,
    standard: 'BEP-20'
  },
  ethereum: {
    key: 'ethereum',
    name: 'Ethereum Mainnet',
    shortName: 'Ethereum',
    kind: 'EVM',
    isTestnet: false,
    chainId: 1,
    chainIdHex: '0x1',
    rpcUrl: 'https://ethereum-rpc.publicnode.com',
    explorer: 'https://etherscan.io',
    nativeCurrency: { name: 'ETH', symbol: 'ETH', decimals: 18 },
    usdtAddress: '0xdAC17F958D2ee523a2206206994597C13D831ec7',
    usdtDecimals: 6,
    standard: 'ERC-20'
  },
  trc20: {
    key: 'trc20',
    name: 'TRON Network (TRC-20)',
    shortName: 'TRON TRC-20',
    kind: 'TRON',
    isTestnet: false,
    chainId: null,
    chainIdHex: null,
    rpcUrl: 'https://api.trongrid.io',
    explorer: 'https://tronscan.org',
    nativeCurrency: { name: 'TRX', symbol: 'TRX', decimals: 6 },
    usdtAddress: 'TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t',
    usdtDecimals: 6,
    standard: 'TRC-20'
  }
};
