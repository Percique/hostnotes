export interface ParsedNote { title: string; preview: string; tags: string[]; links: string[]; images: string[]; todo: number; done: number }
export function parseNote(body: string): ParsedNote;
export function parseHead(body: string): { title: string; preview: string };
export function normalizeTitle(s: string): string;
export function matchTagAt(text: string, pos: number): { name: string; length: number } | null;
