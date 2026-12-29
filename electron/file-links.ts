// Decides what a click on a labelled file link in a chat does. The text comes
// from terminal output, so a click must never launch a program: only documents a
// viewer renders are opened, everything else is shown in Finder.
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { fileURLToPath, pathToFileURL } from 'url';

export type FileLinkPlan =
  | { action: 'open'; url: string }
  | { action: 'reveal'; path: string }
  | { action: 'missing'; path: string }
  | { action: 'invalid' };

const VIEWABLE = new Set([
  '.html', '.htm', '.pdf', '.svg', '.png', '.jpg', '.jpeg', '.gif', '.webp', '.avif', '.mp4', '.webm', '.mov',
]);

export function planFileLink(link: string, hostname = os.hostname()): FileLinkPlan {
  let url: URL;
  let target: string;
  try {
    url = path.isAbsolute(link) ? pathToFileURL(link) : new URL(link);
    if (url.protocol !== 'file:') return { action: 'invalid' };
    // file://<this-mac>/path is a legal spelling; any other host is not this disk.
    if (url.hostname && url.hostname.toLowerCase() === hostname.toLowerCase()) url.hostname = '';
    target = fileURLToPath(url);
  } catch {
    return { action: 'invalid' };
  }
  try {
    // Judge what a symlink points at: page.html -> Something.app must not launch.
    const real = fs.realpathSync(target);
    const viewable = VIEWABLE.has(path.extname(real).toLowerCase()) && fs.statSync(real).isFile();
    if (!viewable) return { action: 'reveal', path: target };
    // Keeps #section and ?query, which a bare path would lose.
    const open = pathToFileURL(real);
    open.search = url.search;
    open.hash = url.hash;
    return { action: 'open', url: open.href };
  } catch {
    return { action: 'missing', path: target };
  }
}
