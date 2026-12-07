function supportsSolana(wallet) {
  try {
    return typeof wallet?.name === 'string' && wallet.name.trim() !== ''
      && Array.isArray(wallet.chains) && wallet.chains.includes('solana:mainnet')
      && typeof wallet.features?.['standard:connect']?.connect === 'function'
      && typeof wallet.features?.['standard:events']?.on === 'function';
  } catch {
    return false;
  }
}

/** Discover compatible providers without requesting accounts or initiating a connection. */
export function observeSolanaWallets(onChange) {
  const wallets = new Set();
  let active = true;
  let ready = false;

  const emit = () => {
    if (ready && active) onChange([...wallets]);
  };

  function register(...providers) {
    const added = [];
    if (active) {
      for (const provider of providers) {
        if (wallets.has(provider) || !supportsSolana(provider)) continue;
        wallets.add(provider);
        added.push(provider);
      }
      if (added.length) emit();
    }

    return () => {
      let changed = false;
      for (const provider of added.splice(0)) {
        if (wallets.delete(provider)) changed = true;
      }
      if (changed) emit();
    };
  }

  const api = Object.freeze({ register });
  const onRegister = ({ detail }) => {
    if (typeof detail === 'function') detail(api);
  };
  window.addEventListener('wallet-standard:register-wallet', onRegister);
  // The ready event discovers extensions that loaded before this page module.
  window.dispatchEvent(new CustomEvent('wallet-standard:app-ready', { detail: api }));
  ready = true;
  emit();

  return () => {
    active = false;
    window.removeEventListener('wallet-standard:register-wallet', onRegister);
    wallets.clear();
  };
}
