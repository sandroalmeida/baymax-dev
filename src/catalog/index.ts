/**
 * Baymax Window Tide Catalog Parser & Task State Mutator Subsystem
 */

import type { ReportKind, TaskStatus } from '../types/index.js';

export interface TaskDocumentMetadata {
  id: string;
  title: string;
  status: TaskStatus;
  kind: ReportKind;
  effort?: string;
  filePath: string;
}

export interface CatalogParser {
  parseTaskDocument(content: string, filePath: string): TaskDocumentMetadata;
}

export interface BadgeMutator {
  updateStatusBadge(content: string, nextStatus: TaskStatus): string;
}

export const CATALOG_SUBSYSTEM = 'catalog';
