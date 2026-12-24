// Deployment preference in index.html. Only this named page is accepted, never a URL.
export function prefersStockPrepHome(): boolean {
  return typeof document !== 'undefined'
    && document.head?.querySelector('meta[name="metasheet-default-home"]')?.getAttribute('content') === 'stock-prep'
}
