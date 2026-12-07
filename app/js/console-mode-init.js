{
  const mainnet = new URLSearchParams(location.search).get('mode') === 'mainnet';
  document.documentElement.dataset.consoleMode = mainnet ? 'mainnet' : 'practice';
  if (mainnet) document.documentElement.dataset.mainnetState = 'checking';
}
