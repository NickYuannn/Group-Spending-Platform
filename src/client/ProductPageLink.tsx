export function productPageTooltip(url: string): string {
  try {
    return `View on ${new URL(url).hostname.replace(/^www\./i, '')}`;
  } catch {
    return 'View on merchant';
  }
}

export function ProductPageLink({ url }: { url: string }) {
  const label = productPageTooltip(url);
  return <a
    className="product-page-link"
    href={url}
    target="_blank"
    rel="noreferrer"
    aria-label={label}
    title={label}
  ><span aria-hidden="true">↗</span></a>;
}
