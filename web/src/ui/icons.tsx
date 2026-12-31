/** The few glyphs the room draws, inline so there is nothing else to fetch. */

/** A chain, for the invite link. */
export const LinkIcon = () => (
    <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true">
        <path d="M10 13a5 5 0 0 0 7.5.5l3-3a5 5 0 0 0-7-7l-1.5 1.5" />
        <path d="M14 11a5 5 0 0 0-7.5-.5l-3 3a5 5 0 0 0 7 7l1.5-1.5" />
    </svg>
);

/** A strip of film, for an entry with no representative frame. */
export const FilmIcon = ({ size = 20 }: { size?: number }) => (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="#39414f" stroke-width="1.6" aria-hidden="true">
        <rect x="2" y="4" width="20" height="16" rx="2" />
        <path d="M7 4v16M17 4v16" />
    </svg>
);

/** Two bars. */
export const PauseIcon = () => (
    <svg width="15" height="15" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
        <rect x="6" y="5" width="4" height="14" rx="1" />
        <rect x="14" y="5" width="4" height="14" rx="1" />
    </svg>
);

/** A triangle. */
export const PlayIcon = ({ size = 12 }: { size?: number }) => (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
        <path d="M7 4l12 8-12 8z" />
    </svg>
);

/** A tick. */
export const TickIcon = () => (
    <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" aria-hidden="true">
        <path d="M20 6 9 17l-5-5" />
    </svg>
);

/** A cross of lines. */
export const PlusIcon = () => (
    <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true">
        <path d="M12 5v14M5 12h14" />
    </svg>
);

/** Two columns of dots: the handle you pick a row up by. */
export const GripIcon = () => (
    <svg width="12" height="16" viewBox="0 0 12 16" fill="currentColor" aria-hidden="true">
        <circle cx="4" cy="3" r="1.4" />
        <circle cx="8" cy="3" r="1.4" />
        <circle cx="4" cy="8" r="1.4" />
        <circle cx="8" cy="8" r="1.4" />
        <circle cx="4" cy="13" r="1.4" />
        <circle cx="8" cy="13" r="1.4" />
    </svg>
);

/** Two lines crossed, for taking something out of the playlist. */
export const CrossIcon = () => (
    <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true">
        <path d="M6 6l12 12M18 6 6 18" />
    </svg>
);
