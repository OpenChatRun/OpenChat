/**
 * The inbox's folders, with how many conversations wait in each. They sit beside the list on a wide screen, and in a
 * menu above it otherwise, so that the conversation keeps its room.
 */
import type { Conversation, InboxSummary } from '@openchat/api-client';
import type { InboxFilter } from '@openchat/api-client/inbox-state';
import { useEffect, useRef, useState } from 'react';
import { intlLocale, t, type MessageKey } from '../i18n';

type Fixed = 'mine' | 'none' | 'overdue' | 'all' | 'myTeams' | 'pending' | 'resolved' | 'archived' | 'spam';
/** A fixed folder, a team's ID (ADR-0031), or a website's. */
export type Folder = Fixed | `team_${string}` | `site_${string}`;
/** Everything open, so that a new conversation nobody has is not missed. */
export const DEFAULT_FOLDER: Folder = 'all';

interface Team {
  id: string;
  name: string;
  memberIds: string[];
}
interface Website {
  id: string;
  name: string;
}
export interface FolderEntry {
  folder: Folder;
  name: string;
  /** Null where a count would only grow, and before the counts are known. */
  count: number | null;
}
export interface FolderGroup {
  label: MessageKey;
  entries: FolderEntry[];
}

const isTeam = (folder: Folder): folder is `team_${string}` => folder.startsWith('team_');
const isWebsite = (folder: Folder): folder is `site_${string}` => folder.startsWith('site_');

/** The teams once a workspace has any, the websites once it has two, and Overdue once it has a response-time target (ADR-0041). */
export function folderGroups(summary: InboxSummary | undefined, teams: Team[], memberId: string, websites: Website[] = []): FolderGroup[] {
  const inTeam = new Map((summary?.teams ?? []).map((row) => [row.teamId, row.open]));
  const teamCount = (team: Team) => (summary ? (inTeam.get(team.id) ?? 0) : null);
  const mine = teams.filter((team) => team.memberIds.includes(memberId));
  const fixed = (folder: Fixed, label: MessageKey, count: number | null = null): FolderEntry => ({ folder, name: t(label), count });
  const groups: FolderGroup[] = [
    {
      label: 'folderGroupOpen',
      entries: [
        fixed('mine', 'homeMine', summary?.mine),
        fixed('none', 'unassigned', summary?.unassigned),
        ...(typeof summary?.overdue === 'number' ? [fixed('overdue', 'inboxOrderOverdue', summary.overdue)] : []),
        fixed('all', 'folderAllOpen', summary?.open),
      ],
    },
  ];
  if (teams.length > 0) {
    groups.push({
      label: 'teamsTab',
      entries: [
        // With one team of their own, that team's folder is the same thing.
        ...(mine.length > 1 ? [fixed('myTeams', 'myTeams', summary ? mine.reduce((sum, team) => sum + (teamCount(team) ?? 0), 0) : null)] : []),
        ...teams.map((team) => ({ folder: team.id as Folder, name: team.name, count: teamCount(team) })),
      ],
    });
  }
  if (websites.length > 1) {
    const onWebsite = new Map((summary?.websites ?? []).map((row) => [row.websiteId, row.open]));
    groups.push({ label: 'sectionWebsites', entries: websites.map(({ id, name }) => ({ folder: id as Folder, name, count: summary ? (onWebsite.get(id) ?? 0) : null })) });
  }
  groups.push({ label: 'folderGroupOther', entries: [fixed('pending', 'statusPending', summary?.pending), fixed('resolved', 'statusResolved'), fixed('archived', 'statusArchived'), fixed('spam', 'spamView', summary?.spam)] });
  return groups;
}

/** What the server is asked for, and what live updates keep a list to. Spam and Overdue say more in the request. */
export function folderFilter(folder: Folder, teams: Team[], memberId: string): InboxFilter {
  const status: Conversation['status'] = folder === 'pending' || folder === 'resolved' || folder === 'archived' ? folder : 'open';
  return {
    status,
    assignee: folder === 'mine' ? memberId : folder === 'none' ? 'none' : undefined,
    ...(folder === 'myTeams' ? { teams: teams.filter((team) => team.memberIds.includes(memberId)).map((team) => team.id) } : isTeam(folder) ? { team: folder } : isWebsite(folder) ? { website: folder } : {}),
  };
}

function Folders({ groups, current, onOpen }: { groups: FolderGroup[]; current: Folder | null; onOpen: (folder: Folder) => void }) {
  const number = new Intl.NumberFormat(intlLocale());
  return groups.map((group) => (
    <div key={group.label} role="group" aria-label={t(group.label)}>
      <p className="px-2.5 py-1 text-xs font-semibold text-slate-600 dark:text-slate-400" aria-hidden="true">{t(group.label)}</p>
      {group.entries.map(({ folder, name, count }) => (
        <button key={folder} type="button" className="settings-item flex items-center gap-2 px-2.5" aria-current={folder === current ? 'true' : undefined} onClick={() => onOpen(folder)}>
          <span className="min-w-0 flex-1 break-words">{name}</span>
          {count !== null && count > 0 && <span className={`text-xs tabular-nums ${folder === 'overdue' ? 'font-semibold text-red-700 dark:text-red-300' : 'opacity-80'}`}>{number.format(count)}</span>}
        </button>
      ))}
    </div>
  ));
}

/** Beside the list, where the window has room for four columns. */
export function FolderColumn(props: { groups: FolderGroup[]; current: Folder | null; onOpen: (folder: Folder) => void }) {
  return (
    <nav aria-label={t('inboxFolders')} className="hidden w-52 shrink-0 space-y-3 overflow-y-auto border-e border-slate-200 px-2 py-3 min-[1400px]:block dark:border-slate-800">
      <Folders {...props} />
    </nav>
  );
}

/** The same folders from a button that names the open one, on anything narrower. */
export function FolderMenu(props: { groups: FolderGroup[]; current: Folder; name: string; onOpen: (folder: Folder) => void }) {
  const [open, setOpen] = useState(false);
  const box = useRef<HTMLDivElement>(null);
  const button = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (!open) return;
    const outside = (event: PointerEvent) => {
      if (!box.current?.contains(event.target as Node)) setOpen(false);
    };
    const escape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      setOpen(false);
      button.current?.focus();
    };
    document.addEventListener('pointerdown', outside);
    document.addEventListener('keydown', escape);
    return () => {
      document.removeEventListener('pointerdown', outside);
      document.removeEventListener('keydown', escape);
    };
  }, [open]);
  return (
    <div ref={box} className="relative min-[1400px]:hidden">
      <button ref={button} type="button" className="field flex cursor-pointer items-center gap-2 text-start font-medium" aria-expanded={open} aria-controls={open ? 'inbox-folders' : undefined} onClick={() => setOpen(!open)}>
        <span className="min-w-0 flex-1 truncate"><span className="sr-only">{t('inboxFolders')}: </span>{props.name}</span>
        <span aria-hidden="true">{open ? '▴' : '▾'}</span>
      </button>
      {open && (
        <nav id="inbox-folders" aria-label={t('inboxFolders')} className="absolute inset-x-0 top-full z-20 mt-1 max-h-[70dvh] space-y-3 overflow-y-auto rounded-xl border border-slate-200 bg-white p-2 shadow-lg dark:border-slate-700 dark:bg-slate-900">
          <Folders
            groups={props.groups}
            current={props.current}
            onOpen={(folder) => {
              setOpen(false);
              button.current?.focus();
              props.onOpen(folder);
            }}
          />
        </nav>
      )}
    </div>
  );
}
