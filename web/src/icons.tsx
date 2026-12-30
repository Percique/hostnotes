import type { ReactNode } from 'react';

const P: Record<string, ReactNode> = {
  notes: <><path d="M6 4h12v16H6z" /><path d="M9.5 9h5M9.5 13h5" /></>,
  todo: <><rect x="4" y="4" width="16" height="16" rx="5" /><path d="m8.5 12.2 2.5 2.5 4.6-5" /></>,
  unfiled: <><path d="M4.5 13.5V17a2.5 2.5 0 0 0 2.5 2.5h10a2.5 2.5 0 0 0 2.5-2.5v-3.5" /><path d="M4.5 13.5h4.2l1.3 2h4l1.3-2h4.2" /><path d="M5.5 13.5 7.2 7a2 2 0 0 1 1.9-1.5h5.8A2 2 0 0 1 16.8 7l1.7 6.5" /></>,
  folder: <path d="M3.5 7.5A2.2 2.2 0 0 1 5.7 5.3h3.6c.6 0 1.2.3 1.6.8l1 1.2c.3.4.8.6 1.3.6h5.1a2.2 2.2 0 0 1 2.2 2.2v6.7a2.2 2.2 0 0 1-2.2 2.2H5.7a2.2 2.2 0 0 1-2.2-2.2z" />,
  folderPlus: <><path d="M3.5 7.5A2.2 2.2 0 0 1 5.7 5.3h3.6c.6 0 1.2.3 1.6.8l1 1.2c.3.4.8.6 1.3.6h5.1a2.2 2.2 0 0 1 2.2 2.2v6.7a2.2 2.2 0 0 1-2.2 2.2H5.7a2.2 2.2 0 0 1-2.2-2.2z" /><path d="M12 10.7v4.6M9.7 13h4.6" /></>,
  folderMove: <><path d="M3.5 7.5A2.2 2.2 0 0 1 5.7 5.3h3.6c.6 0 1.2.3 1.6.8l1 1.2c.3.4.8.6 1.3.6h5.1a2.2 2.2 0 0 1 2.2 2.2v6.7a2.2 2.2 0 0 1-2.2 2.2H5.7a2.2 2.2 0 0 1-2.2-2.2z" /><path d="M9.2 13h5.6M12.5 10.5 15 13l-2.5 2.5" /></>,
  edit: <><path d="M15.2 5.2a2.1 2.1 0 0 1 3 3L9.3 17.1l-4 1 1-4z" /></>,
  palette: <><circle cx="12" cy="12" r="8" /><circle cx="9.2" cy="10" r="1.1" fill="currentColor" stroke="none" /><circle cx="14.5" cy="9.5" r="1.1" fill="currentColor" stroke="none" /><circle cx="15.5" cy="14" r="1.1" fill="currentColor" stroke="none" /><circle cx="9.5" cy="14.5" r="1.1" fill="currentColor" stroke="none" /></>,
  layers: <><path d="m12 4.5 8 4.2-8 4.2-8-4.2z" /><path d="m4 12.6 8 4.2 8-4.2" /><path d="m4 16.4 8 4.2 8-4.2" /></>,
  trash: <path d="M5 7h14M10 4h4M7 7l1 13h8l1-13M10.5 11v5M13.5 11v5" />,
  pin: <path d="M9 4h6l-1 6 3 3.5H7L10 10zM12 13.5V20" />,
  format: <path d="M4 18 8.500 6 13 18M5.500 14h6M15.500 18v-5a2.500 2.500 0 0 1 5 0v5M15.500 15.500h5" />,
  more: <><circle cx="6" cy="12" r="1.100" fill="currentColor" /><circle cx="12" cy="12" r="1.100" fill="currentColor" /><circle cx="18" cy="12" r="1.100" fill="currentColor" /></>,
  leaf: <path d="M6 18C5 10 10 5 19 5c0 9-5 14-13 13zM6 18l7-7" />,
  number: <path d="M11 7h8M11 12h8M11 17h8M5 6l1.500-1v4.500M5 14.500h2.500L5 18h2.500" />,
  plus: <path d="M12 5v14M5 12h14" />,
  search: <><circle cx="11" cy="11" r="6" /><path d="m15.5 15.5 4 4" /></>,
  sort: <path d="M5 7h14M7.5 12h9M10 17h4" />,
  chevron: <path d="m9 6 6 6-6 6" />,
  back: <path d="m14.5 5-7 7 7 7" />,
  panels: <><rect x="4" y="5" width="16" height="14" rx="3" /><path d="M10 5v14" /></>,
  info: <><circle cx="12" cy="12" r="8" /><path d="M12 11v5M12 8v.1" /></>,
  close: <path d="m6.5 6.5 11 11M17.5 6.5l-11 11" />,
  sun: <><circle cx="12" cy="12" r="3.6" /><path d="M12 4v1.5M12 18.500V20M4 12h1.500M18.500 12H20M6.300 6.300l1.100 1.100M16.600 16.600l1.100 1.100M17.700 6.300l-1.100 1.100M7.400 16.600l-1.100 1.100" /></>,
  moon: <path d="M19 14.500A7.500 7.500 0 0 1 9.500 5a7.500 7.500 0 1 0 9.500 9.500z" />,
  auto: <><circle cx="12" cy="12" r="7.500" /><path d="M12 4.500v15a7.500 7.500 0 0 0 0-15z" fill="currentColor" /></>,
  exit: <path d="M10 5H6v14h4M10 12h9M15.500 8.500 19 12l-3.500 3.500" />,
  restore: <path d="M5 11a7 7 0 1 1 1.500 5M5 6v5h5" />,
  heading: <path d="M7 5v14M17 5v14M7 12h10" />,
  bold: <path d="M8 5h5a3.400 3.400 0 0 1 0 6.800H8zM8 11.800h6a3.600 3.600 0 0 1 0 7.200H8z" />,
  italic: <path d="M10.500 5H17M7 19h6.500M14 5l-4 14" />,
  bullet: <><path d="M11 7h8M11 12h8M11 17h8" /><circle cx="6" cy="7" r="1.200" fill="currentColor" /><circle cx="6" cy="12" r="1.200" fill="currentColor" /><circle cx="6" cy="17" r="1.200" fill="currentColor" /></>,
  quote: <path d="M6 6v12M10 8h9M10 12h9M10 16h6" />,
  image: <><rect x="4" y="5" width="16" height="14" rx="3" /><circle cx="9" cy="10" r="1.400" /><path d="m5 17 4.500-4 3 2.500 3-3L20 16" /></>,
  undo: <path d="M9 7 4 12l5 5M4 12h11a5 5 0 0 1 0 10h-2" />,
  redo: <path d="m15 7 5 5-5 5M20 12H9a5 5 0 0 0 0 10h2" />,
  indent: <path d="M4 7h16M11 12h9M11 17h9M4 11.5 7.5 14.5 4 17.5" />,
  outdent: <path d="M4 7h16M11 12h9M11 17h9M7.5 11.5 4 14.5 7.5 17.5" />,
  link: <path d="M10 14a4 4 0 0 0 5.66 0l2.83-2.83a4 4 0 0 0-5.66-5.66L11.4 6.94M14 10a4 4 0 0 0-5.66 0l-2.83 2.83a4 4 0 0 0 5.66 5.66l1.42-1.42" />,
  tag: <path d="M9.5 4 7.5 20M16.5 4l-2 16M4.5 9.5h15M3.5 14.5h15" />,
  keyboardDown: <><rect x="3" y="5" width="18" height="10" rx="2.2" /><path d="M7 9h.01M10.5 9h.01M14 9h.01M17 9h.01M8.5 12h7M9.5 18.5 12 21l2.5-2.5" /></>,
  share: <path d="M12 4v11M8 8l4-4 4 4M5 14v4a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2v-4" />,
  copy: <><rect x="9" y="9" width="11" height="11" rx="2.5" /><path d="M15 9V6.5A2.5 2.5 0 0 0 12.5 4h-6A2.5 2.5 0 0 0 4 6.5v6A2.5 2.5 0 0 0 6.5 15H9" /></>,
  code: <path d="m8 8-4 4 4 4M16 8l4 4-4 4M13.5 6l-3 12" />,
  highlight: <path d="m14.5 4.5 5 5-9.5 9.5H5v-5zM4 20h16" />,
  check: <path d="m5.5 12.5 4.2 4.2L18.5 8" />,
  clock: <><circle cx="12" cy="12" r="8" /><path d="M12 8v4l2.8 2" /></>,
  download: <path d="M12 4v11M8 11.5l4 4 4-4M5 19h14" />,
  widget: <><rect x="4" y="4" width="7" height="7" rx="2" /><rect x="13" y="4" width="7" height="7" rx="2" /><rect x="4" y="13" width="7" height="7" rx="2" /><path d="M16.5 13.5v6M13.5 16.5h6" /></>,
  chevronUp: <path d="m6 15 6-6 6 6" />,
  chevronDown: <path d="m6 9 6 6 6-6" />,
  camera: <><path d="M4 8.5A2.5 2.5 0 0 1 6.5 6h2l1.3-2h4.4l1.3 2h2A2.5 2.5 0 0 1 20 8.5v9a2.5 2.5 0 0 1-2.5 2.5h-11A2.5 2.5 0 0 1 4 17.5z" /><circle cx="12" cy="13" r="3.2" /></>,
  grip: <><circle cx="9" cy="7" r="1.2" fill="currentColor" stroke="none" /><circle cx="15" cy="7" r="1.2" fill="currentColor" stroke="none" /><circle cx="9" cy="12" r="1.2" fill="currentColor" stroke="none" /><circle cx="15" cy="12" r="1.2" fill="currentColor" stroke="none" /><circle cx="9" cy="17" r="1.2" fill="currentColor" stroke="none" /><circle cx="15" cy="17" r="1.2" fill="currentColor" stroke="none" /></>,
  page: <><path d="M6 3.5h8l4 4V20.5H6z" /><path d="M14 3.5v4h4M9.5 12h5M9.5 15.5h3.5" /></>,
  focus: <><path d="M5 5v14" strokeWidth="2.4" /><path d="M10 8h9M10 12h9M10 16h6" /></>,
  card: <><rect x="4" y="5" width="16" height="14" rx="3.5" /><path d="M8 10h8M8 14h5" /></>,
  toggle: <><path d="m6 8 4 4-4 4z" fill="currentColor" /><path d="M13 9h7M13 15h5" /></>,
  duplicate: <><rect x="8" y="8" width="11" height="11" rx="2.5" /><path d="M5 15.5V6.5A2.5 2.5 0 0 1 7.5 4h9" /><path d="M13.5 11v5M11 13.5h5" /></>,
  table: <><rect x="4" y="5" width="16" height="14" rx="2.5" /><path d="M4 10h16M10 5v14" /></>,
  divider: <path d="M4 12h16" />,
  arrowUp: <path d="M12 19V5M6.5 10.5 12 5l5.5 5.5" />,
  arrowDown: <path d="M12 5v14M6.5 13.5 12 19l5.5-5.5" />,
  tip: <path d="M9 18h6M10 21h4M12 3a6 6 0 0 0-3.8 10.6c.7.6 1.3 1.5 1.5 2.4h4.6c.2-.9.8-1.8 1.5-2.4A6 6 0 0 0 12 3z" />,
  warning: <><path d="M12 4 3.5 19h17z" /><path d="M12 10v4.2M12 17v.1" /></>,
  important: <><circle cx="12" cy="12" r="8" /><path d="M12 8v4.5M12 16v.1" /></>,
  style: <><rect x="4" y="4" width="16" height="16" rx="4" /><path d="M8.5 15.5 12 7.5l3.5 8M9.8 13h4.4" /></>,
  user: <><circle cx="12" cy="8.5" r="3.5" /><path d="M5.5 19.5a6.5 6.5 0 0 1 13 0" /></>,
  eye: <><path d="M2.5 12s3.5-6 9.5-6 9.5 6 9.5 6-3.5 6-9.5 6-9.5-6-9.5-6z" /><circle cx="12" cy="12" r="2.7" /></>,
  eyeOff: <><path d="M3 3l18 18M10.6 10.6a2.5 2.5 0 0 0 3.5 3.5M9.4 6.2A9.8 9.8 0 0 1 12 6c6 0 9.5 6 9.5 6a16.5 16.5 0 0 1-3.3 4.1M6.3 7.7A16.5 16.5 0 0 0 2.5 12s3.5 6 9.5 6c1.5 0 2.9-.4 4.1-1" /></>,
  server: <><rect x="4" y="4.5" width="16" height="6" rx="2" /><rect x="4" y="13.5" width="16" height="6" rx="2" /><circle cx="8" cy="7.5" r=".8" fill="currentColor" stroke="none" /><circle cx="8" cy="16.5" r=".8" fill="currentColor" stroke="none" /></>,
};
export const Icon = ({ name, size = 20 }: { name: string; size?: number }) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.500" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">{P[name]}</svg>
);

/** Soft-filled folder icon in the style of Craft Docs (colored SVG or emoji). */
export const FolderIcon = ({
  icon,
  color,
  size = 16,
}: {
  icon?: string | null;
  color?: string | null;
  size?: number;
}) => {
  if (icon) {
    return (
      <span
        className="folder-emoji"
        style={{ fontSize: `${(size * 0.76).toFixed(1)}px`, width: size, height: size }}
        aria-hidden="true"
      >
        {icon}
      </span>
    );
  }
  return (
    <svg
      className="folder-svg"
      data-color={color || undefined}
      width={size}
      height={size}
      viewBox="0 0 20 20"
      fill="none"
      aria-hidden="true"
    >
      <path
        d="M2.2 5.4A2.2 2.2 0 0 1 4.4 3.2h3.25c.56 0 1.09.26 1.43.7l.72.94c.22.28.56.46.92.46h4.88a2.2 2.2 0 0 1 2.2 2.2v7.1a2.2 2.2 0 0 1-2.2 2.2H4.4a2.2 2.2 0 0 1-2.2-2.2V5.4Z"
        fill="currentColor"
        fillOpacity="0.24"
      />
      <path
        d="M2.2 7.5h15.6v7.1a2.2 2.2 0 0 1-2.2 2.2H4.4a2.2 2.2 0 0 1-2.2-2.2V7.5Z"
        fill="currentColor"
        fillOpacity="0.16"
      />
      <path
        d="M2.7 5.5A1.8 1.8 0 0 1 4.5 3.7h3.1c.48 0 .93.22 1.22.6l.74.96c.24.31.6.49.99.49h4.95a1.8 1.8 0 0 1 1.8 1.8v7a1.8 1.8 0 0 1-1.8 1.8h-11a1.8 1.8 0 0 1-1.8-1.8v-9Z"
        stroke="currentColor"
        strokeWidth="1.35"
        strokeLinejoin="round"
      />
    </svg>
  );
};
export const Logo = ({ size = 28 }: { size?: number }) => (
  <svg width={size} height={size} viewBox="0 0 32 32" aria-hidden="true">
    <circle cx="8" cy="9" r="4.500" fill="var(--accent)" />
    <path d="M17 9h11M4.500 18.500h23.500M4.500 27h14" stroke="currentColor" strokeWidth="3.200" strokeLinecap="round" />
  </svg>
);
