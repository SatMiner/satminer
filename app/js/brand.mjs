const palette = document.querySelector('#colors');
const status = palette.querySelector('.copy-status');
let dismissMessage;

palette.addEventListener('click', async (event) => {
  const hex = event.target.closest('button')?.querySelector('code')?.textContent;
  if (!hex) return;

  try {
    await navigator.clipboard.writeText(hex);
    status.textContent = `Copied ${hex}`;
  } catch {
    status.textContent = `Select and copy ${hex} manually.`;
  }
  clearTimeout(dismissMessage);
  dismissMessage = setTimeout(() => { status.textContent = ''; }, 3500);
});
