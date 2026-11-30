// A grant is one complete tuple. Combining separately authorized dimensions
// would let a role operate on a connection that only another operation can use.
export interface WorkloadGrant {
  tenantId: string;
  connectionId: string;
  tool: string;
  operation: string;
}

export interface RoleSnapshot {
  tenantId: string;
  roleId: string;
  grants: readonly WorkloadGrant[];
}

function containsGrant(role: RoleSnapshot, requested: WorkloadGrant): boolean {
  return requested.tenantId === role.tenantId && role.grants.some(grant =>
    grant.tenantId === requested.tenantId &&
    grant.connectionId === requested.connectionId &&
    grant.tool === requested.tool &&
    grant.operation === requested.operation
  );
}

export function grantsDispatch(
  ceiling: RoleSnapshot,
  current: RoleSnapshot | undefined,
  requested: WorkloadGrant,
): boolean {
  return !!current && current.roleId === ceiling.roleId &&
    containsGrant(ceiling, requested) && containsGrant(current, requested);
}

// Role assignment authority is checked independently by the caller. This
// subset test also applies to roles that the caller is authorized to assign.
export function childFitsParent(
  parent: RoleSnapshot,
  currentParent: RoleSnapshot | undefined,
  child: RoleSnapshot,
): boolean {
  return !!currentParent && currentParent.tenantId === parent.tenantId &&
    currentParent.roleId === parent.roleId && child.tenantId === parent.tenantId &&
    child.grants.every(grant => grantsDispatch(parent, currentParent, grant));
}
