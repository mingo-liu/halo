try {
  const value = JSON.parse(localStorage.getItem('halo.appearance') || 'null');
  if (value && ['light', 'dark', 'system'].includes(value.mode) && ['green', 'blue', 'purple', 'orange'].includes(value.color)) {
    document.querySelector('meta[name="color-scheme"]').content = value.mode === 'system' ? 'light dark' : value.mode;
    document.documentElement.dataset.theme = value.color;
  }
} catch {}
