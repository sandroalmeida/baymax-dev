import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  DatabaseManager,
  DEFAULT_MIGRATIONS,
  MigrationRunner,
  ProjectStore,
  validateGitRepository,
} from '../src/db/index.js';

describe('ProjectStore & Git Repository Validation', () => {
  let tempDir: string;
  let validGitRepo: string;
  let gitWorktreeRepo: string;
  let nonGitDir: string;
  let testFile: string;
  let dbManager: DatabaseManager;
  let store: ProjectStore;

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'baymax-proj-test-'));

    // Valid git repo with .git directory
    validGitRepo = path.join(tempDir, 'repo-a');
    fs.mkdirSync(path.join(validGitRepo, '.git'), { recursive: true });

    // Valid git worktree with .git file
    gitWorktreeRepo = path.join(tempDir, 'repo-worktree');
    fs.mkdirSync(gitWorktreeRepo, { recursive: true });
    fs.writeFileSync(path.join(gitWorktreeRepo, '.git'), 'gitdir: /path/to/main/.git/worktrees/wt');

    // Directory without .git
    nonGitDir = path.join(tempDir, 'not-a-git-repo');
    fs.mkdirSync(nonGitDir, { recursive: true });

    // Regular file
    testFile = path.join(tempDir, 'file.txt');
    fs.writeFileSync(testFile, 'some text');

    // In-memory database with migrations applied
    dbManager = new DatabaseManager({ dbPath: ':memory:' });
    const runner = new MigrationRunner(dbManager.getDatabase(), DEFAULT_MIGRATIONS);
    runner.runPendingMigrations();

    store = new ProjectStore(dbManager.getDatabase());
  });

  afterEach(() => {
    dbManager.close();
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  describe('validateGitRepository', () => {
    it('resolves valid git repository directory', () => {
      const resolved = validateGitRepository(validGitRepo);
      expect(resolved).toBe(path.resolve(validGitRepo));
    });

    it('resolves git worktree with .git file', () => {
      const resolved = validateGitRepository(gitWorktreeRepo);
      expect(resolved).toBe(path.resolve(gitWorktreeRepo));
    });

    it('throws when target directory does not exist', () => {
      const nonExistent = path.join(tempDir, 'does-not-exist');
      expect(() => validateGitRepository(nonExistent)).toThrowError(/directory does not exist/);
    });

    it('throws when target path is a file instead of directory', () => {
      expect(() => validateGitRepository(testFile)).toThrowError(/path is not a directory/);
    });

    it('throws when directory is not a git repository', () => {
      expect(() => validateGitRepository(nonGitDir)).toThrowError(
        /directory is not a git repository \(missing \.git\)/,
      );
    });

    it('does not resolve relative project paths against the daemon checkout', () => {
      expect(() => validateGitRepository('./repo-a')).toThrowError(/Project path must be absolute/);
    });
  });

  describe('ProjectStore CRUD', () => {
    it('adds a project with default basename and false active flag', () => {
      const project = store.addProject({ path: validGitRepo });

      expect(project.id).toBeDefined();
      expect(project.name).toBe('repo-a');
      expect(project.path).toBe(path.resolve(validGitRepo));
      expect(project.isActive).toBe(false);
      expect(project.createdAt).toBeDefined();

      const retrieved = store.getProject(project.id);
      expect(retrieved).toEqual(project);
    });

    it('adds a project with custom name and isActive: true', () => {
      const project = store.addProject({
        path: validGitRepo,
        name: 'Custom Repo Name',
        isActive: true,
      });

      expect(project.name).toBe('Custom Repo Name');
      expect(project.isActive).toBe(true);

      const active = store.getActiveProject();
      expect(active?.id).toBe(project.id);
    });

    it('rejects adding duplicate project paths', () => {
      store.addProject({ path: validGitRepo });

      expect(() => store.addProject({ path: validGitRepo })).toThrowError(
        /Project already registered with path/,
      );
    });

    it('rejects adding non-git directories', () => {
      expect(() => store.addProject({ path: nonGitDir })).toThrowError(
        /directory is not a git repository/,
      );
    });

    it('finds project by path', () => {
      const created = store.addProject({ path: validGitRepo });
      const found = store.getProjectByPath(validGitRepo);

      expect(found?.id).toBe(created.id);
      expect(store.getProjectByPath('/non/existent')).toBeNull();
    });

    it('lists all registered projects mapped with boolean isActive', () => {
      const p1 = store.addProject({ path: validGitRepo, name: 'Repo A' });
      const p2 = store.addProject({
        path: gitWorktreeRepo,
        name: 'Repo WT',
        isActive: true,
      });

      const list = store.listProjects();
      expect(list.length).toBe(2);

      const ids = list.map((p) => p.id);
      expect(ids).toContain(p1.id);
      expect(ids).toContain(p2.id);

      const wt = list.find((p) => p.id === p2.id);
      expect(wt?.isActive).toBe(true);

      const a = list.find((p) => p.id === p1.id);
      expect(a?.isActive).toBe(false);
    });

    it('switches active project atomically ensuring single active project', () => {
      const p1 = store.addProject({ path: validGitRepo, isActive: true });
      expect(store.getActiveProject()?.id).toBe(p1.id);

      const p2 = store.addProject({ path: gitWorktreeRepo, isActive: false });
      expect(store.getActiveProject()?.id).toBe(p1.id);

      const updatedP2 = store.setActiveProject(p2.id);
      expect(updatedP2.isActive).toBe(true);

      expect(store.getActiveProject()?.id).toBe(p2.id);
      expect(store.getProject(p1.id)?.isActive).toBe(false);
    });

    it('throws error when setting active on non-existent project', () => {
      expect(() => store.setActiveProject('non-existent-id')).toThrowError(
        /project with id "non-existent-id" not found/,
      );
    });

    it('removes project by id', () => {
      const p = store.addProject({ path: validGitRepo });
      expect(store.getProject(p.id)).not.toBeNull();

      const removed = store.removeProject(p.id);
      expect(removed).toBe(true);
      expect(store.getProject(p.id)).toBeNull();

      const removeAgain = store.removeProject(p.id);
      expect(removeAgain).toBe(false);
    });

    it('handles paths with surrounding whitespace and case-preserved names', () => {
      const p = store.addProject({
        path: `  ${validGitRepo}  `,
        name: 'My Special Project Name',
      });

      expect(p.name).toBe('My Special Project Name');
      expect(p.path).toBe(path.resolve(validGitRepo));

      const found = store.getProjectByPath(`  ${validGitRepo} \n`);
      expect(found?.id).toBe(p.id);
    });

    it('manages sequential active project switching across multiple projects', () => {
      const repo3 = path.join(tempDir, 'repo-c');
      fs.mkdirSync(path.join(repo3, '.git'), { recursive: true });

      const p1 = store.addProject({ path: validGitRepo, isActive: true });
      const p2 = store.addProject({ path: gitWorktreeRepo, isActive: false });
      const p3 = store.addProject({ path: repo3, isActive: false });

      expect(store.getActiveProject()?.id).toBe(p1.id);

      // Switch to p2
      store.setActiveProject(p2.id);
      expect(store.getActiveProject()?.id).toBe(p2.id);
      expect(store.getProject(p1.id)?.isActive).toBe(false);
      expect(store.getProject(p3.id)?.isActive).toBe(false);

      // Switch to p3
      store.setActiveProject(p3.id);
      expect(store.getActiveProject()?.id).toBe(p3.id);
      expect(store.getProject(p2.id)?.isActive).toBe(false);

      // Deleting active project p3 leaves getActiveProject as null
      store.removeProject(p3.id);
      expect(store.getActiveProject()).toBeNull();
    });
  });
});
