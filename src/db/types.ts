export interface ProjectRecord {
  id: string;
  name: string;
  path: string;
  isActive: boolean;
  createdAt: string;
}

export interface CreateProjectInput {
  path: string;
  name?: string;
  isActive?: boolean;
}

export interface ProjectRow {
  id: string;
  name: string;
  path: string;
  is_active: number;
  created_at: string;
}
