import { Button } from "./button";

/**
 * Previous and Next for a list shown a page at a time, with where the
 * reader is ("Page 2 of 5"). Plain links, so a page can be bookmarked and
 * works before the page's script has loaded. Nothing for a list of one
 * page.
 */
export function Pager(props: {
  page: number;
  pageCount: number;
  /** The address of a page of the list, keeping whatever else the list is showing. */
  hrefFor: (page: number) => string;
}) {
  const { page, pageCount, hrefFor } = props;
  if (pageCount <= 1) {
    return null;
  }
  return (
    <nav aria-label="Pages" className="flex items-center justify-between gap-2 text-sm">
      {page > 1 ? (
        <Button asChild variant="outline">
          <a href={hrefFor(page - 1)}>Previous</a>
        </Button>
      ) : (
        <span />
      )}
      <span className="text-muted-foreground">
        Page {page} of {pageCount}
      </span>
      {page < pageCount ? (
        <Button asChild variant="outline">
          <a href={hrefFor(page + 1)}>Next</a>
        </Button>
      ) : (
        <span />
      )}
    </nav>
  );
}
