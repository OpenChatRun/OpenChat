import { describe, expect, it } from 'vitest';
import { folderFilter, folderGroups } from './folders';

const summary = { open: 6, unassigned: 2, mine: 1, pending: 1, unread: 3, overdue: null, spam: 4, teams: [{ teamId: 'team_a', open: 2 }], websites: [{ websiteId: 'site_a', open: 5 }] };
const team = (id: string, memberIds: string[]) => ({ id, name: id, memberIds });
const names = (groups: ReturnType<typeof folderGroups>) => groups.map((group) => group.entries.map((entry) => entry.folder));

describe('the inbox folders', () => {
  it('leave out teams and Overdue until the workspace uses them', () => {
    expect(names(folderGroups(summary, [], 'mem_1'))).toEqual([['mine', 'none', 'all'], ['pending', 'resolved', 'archived', 'spam']]);
    expect(names(folderGroups({ ...summary, overdue: 0 }, [], 'mem_1'))[0]).toEqual(['mine', 'none', 'overdue', 'all']);
  });

  it('count each team, and all of a member’s own when they are in several', () => {
    const one = folderGroups(summary, [team('team_a', ['mem_1']), team('team_b', [])], 'mem_1');
    expect(one[1]!.entries.map((entry) => [entry.folder, entry.count])).toEqual([['team_a', 2], ['team_b', 0]]);
    const both = folderGroups(summary, [team('team_a', ['mem_1']), team('team_b', ['mem_1'])], 'mem_1');
    expect(both[1]!.entries[0]).toMatchObject({ folder: 'myTeams', count: 2 });
  });

  it('list the websites once there are two', () => {
    const site = (id: string) => ({ id, name: id });
    expect(folderGroups(summary, [], 'mem_1', [site('site_a')])).toHaveLength(2);
    const two = folderGroups(summary, [], 'mem_1', [site('site_a'), site('site_b')]);
    expect(two[1]!.entries.map((entry) => [entry.folder, entry.count])).toEqual([['site_a', 5], ['site_b', 0]]);
    expect(folderFilter('site_a', [], 'mem_1')).toEqual({ status: 'open', assignee: undefined, website: 'site_a' });
  });

  it('show no count for what only grows, or before the counts are known', () => {
    const count = (folder: string, from = folderGroups(summary, [], 'mem_1')) => from.flatMap((group) => group.entries).find((entry) => entry.folder === folder)?.count;
    expect([count('resolved'), count('archived'), count('spam')]).toEqual([null, null, 4]);
    expect(count('all', folderGroups(undefined, [], 'mem_1'))).toBeNull();
  });

  it('ask for one status, and one assignee or team', () => {
    const teams = [team('team_a', ['mem_1']), team('team_b', [])];
    expect(folderFilter('all', teams, 'mem_1')).toEqual({ status: 'open', assignee: undefined });
    expect(folderFilter('mine', teams, 'mem_1')).toEqual({ status: 'open', assignee: 'mem_1' });
    expect(folderFilter('team_b', teams, 'mem_1')).toEqual({ status: 'open', assignee: undefined, team: 'team_b' });
    expect(folderFilter('myTeams', teams, 'mem_1')).toEqual({ status: 'open', assignee: undefined, teams: ['team_a'] });
    expect(folderFilter('resolved', teams, 'mem_1')).toEqual({ status: 'resolved', assignee: undefined });
  });
});
