/**
 * SOVRA Web3 EVM USDT Adapter (Zero-dependency EIP-1193)
 * Supports MetaMask / Rabby / Coinbase Wallet / OKX Wallet:
 *  - Account connection & network switching
 *  - Reading ERC-20 USDT balance via eth_call (balanceOf)
 *  - Direct ERC-20 USDT transfer to SOVRA Treasury Vault
 *  - ERC-20 approve for SovraPredictionVault smart contract
 */

const SELECTORS = {
  balanceOf: '0x70a08231', // balanceOf(address)
  transfer: '0xa9059cbb',  // transfer(address,uint256)
  approve: '0x095ea7b3'    // approve(address,uint256)
};

function padAddress(addr) {
  return String(addr).toLowerCase().replace(/^0x/, '').padStart(64, '0');
}

function padUint256(bigIntVal) {
  return BigInt(bigIntVal).toString(16).padStart(64, '0');
}

export function toTokenUnits(humanAmount, decimals = 6) {
  const str = String(humanAmount).trim();
  if (!/^\d+(\.\d+)?$/.test(str)) throw new Error('Invalid token amount');
  const [whole, frac = ''] = str.split('.');
  const paddedFrac = frac.slice(0, decimals).padEnd(decimals, '0');
  return BigInt(whole) * (10n ** BigInt(decimals)) + BigInt(paddedFrac || '0');
}

export function fromTokenUnits(rawHex, decimals = 6) {
  if (!rawHex || rawHex === '0x') return 0;
  const val = BigInt(rawHex);
  const divisor = 10n ** BigInt(decimals);
  const whole = val / divisor;
  const frac = val % divisor;
  const fracStr = frac.toString().padStart(decimals, '0').slice(0, 4);
  return Number(`${whole}.${fracStr}`);
}

export const Web3Usdt = {
  hasProvider() {
    return typeof window !== 'undefined' && Boolean(window.ethereum);
  },

  async connect() {
    if (!this.hasProvider()) {
      throw new Error('No EVM wallet detected. Install MetaMask, Rabby, or OKX Wallet.');
    }
    const accounts = await window.ethereum.request({ method: 'eth_requestAccounts' });
    const chainIdHex = await window.ethereum.request({ method: 'eth_chainId' });
    if (!accounts || !accounts.length) throw new Error('Wallet connection rejected');
    return {
      address: accounts[0],
      chainIdHex: chainIdHex.toLowerCase(),
      chainId: parseInt(chainIdHex, 16)
    };
  },

  async switchNetwork(net) {
    if (!this.hasProvider()) throw new Error('No EVM wallet detected');
    if (net.kind !== 'EVM') throw new Error(`${net.name} is non-EVM; use direct TRC-20 deposit.`);
    try {
      await window.ethereum.request({
        method: 'wallet_switchEthereumChain',
        params: [{ chainId: net.chainIdHex }]
      });
    } catch (err) {
      if (err && err.code === 4902) {
        await window.ethereum.request({
          method: 'wallet_addEthereumChain',
          params: [{
            chainId: net.chainIdHex,
            chainName: net.name,
            rpcUrls: [net.rpcUrl],
            blockExplorerUrls: [net.explorer],
            nativeCurrency: net.nativeCurrency
          }]
        });
      } else {
        throw err;
      }
    }
    return true;
  },

  async getUsdtBalance(account, net) {
    if (!this.hasProvider() || !account || !net || net.kind !== 'EVM') return null;
    try {
      const data = SELECTORS.balanceOf + padAddress(account);
      const result = await window.ethereum.request({
        method: 'eth_call',
        params: [{ to: net.usdtAddress, data }, 'latest']
      });
      return fromTokenUnits(result, net.usdtDecimals);
    } catch {
      return null;
    }
  },

  async sendUsdtDeposit({ from, toVault, amount, net }) {
    if (!this.hasProvider()) throw new Error('No EVM wallet detected');
    if (net.kind !== 'EVM') throw new Error('Select an EVM network for MetaMask deposit');
    await this.switchNetwork(net);
    const units = toTokenUnits(amount, net.usdtDecimals);
    const data = SELECTORS.transfer + padAddress(toVault) + padUint256(units);
    const txHash = await window.ethereum.request({
      method: 'eth_sendTransaction',
      params: [{
        from,
        to: net.usdtAddress,
        data
      }]
    });
    return txHash;
  },

  async approveContract({ from, spender, amount, net }) {
    if (!this.hasProvider()) throw new Error('No EVM wallet detected');
    await this.switchNetwork(net);
    const units = toTokenUnits(amount, net.usdtDecimals);
    const data = SELECTORS.approve + padAddress(spender) + padUint256(units);
    const txHash = await window.ethereum.request({
      method: 'eth_sendTransaction',
      params: [{
        from,
        to: net.usdtAddress,
        data
      }]
    });
    return txHash;
  }
};
