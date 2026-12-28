// Reporting hierarchy & authorization helpers for LeaveMS and Portal User Management.
//
// Role hierarchy:
//   admin (including owner) -> manager -> team_lead -> employee
//
// Relationships:
// - A team_lead can report to one or more managers (`managerIds`, with `managerId` synced to the first).
// - An employee can be placed under one or more team leads (`teamLeadIds`), and/or directly under manager(s).
// - A manager's effective team includes their assigned team_leads AND all employees under those team_leads
//   (plus any direct reports).

const ROLES = ['admin', 'manager', 'team_lead', 'employee'];

const ROLE_LABEL = {
  owner: 'Owner',
  admin: 'Admin',
  manager: 'Manager',
  team_lead: 'Team Lead',
  employee: 'Employee',
};

function roleLabel(role, isOwner = false) {
  if (isOwner) return 'Owner';
  return ROLE_LABEL[role] || role || '';
}

function toIdList(val) {
  const arr = Array.isArray(val) ? val : (val === null || val === undefined || val === '' ? [] : [val]);
  const seen = new Set();
  const out = [];
  for (const raw of arr) {
    const n = Number(raw);
    if (Number.isInteger(n) && n > 0 && !seen.has(n)) {
      seen.add(n);
      out.push(n);
    }
  }
  return out;
}

function userMap(users) {
  return users instanceof Map ? users : new Map((users || []).map((u) => [u.id, u]));
}

function teamLeadIdsOf(u, usersOrMap) {
  if (!u || u.role !== 'employee') return [];
  const byId = userMap(usersOrMap);
  let ids;
  if (Array.isArray(u.teamLeadIds)) {
    ids = toIdList(u.teamLeadIds);
  } else if (u.managerId && byId.get(Number(u.managerId))?.role === 'team_lead') {
    ids = [Number(u.managerId)];
  } else {
    ids = [];
  }
  return ids.filter((id) => {
    const tl = byId.get(id);
    return tl && tl.id !== u.id && tl.role === 'team_lead';
  });
}

function directManagerIdsOf(u, usersOrMap) {
  if (!u) return [];
  const byId = userMap(usersOrMap);
  let ids;
  if (Array.isArray(u.managerIds)) {
    ids = toIdList(u.managerIds);
  } else if (u.managerId) {
    const legacyTarget = byId.get(Number(u.managerId));
    // Legacy records where an employee's managerId pointed to a team_lead belong in teamLeadIdsOf
    if (u.role === 'employee' && legacyTarget?.role === 'team_lead') ids = [];
    else ids = [Number(u.managerId)];
  } else {
    ids = [];
  }
  return ids.filter((id) => {
    const mgr = byId.get(id);
    return mgr && mgr.id !== u.id;
  });
}

function tlOnlyManagerIdsOf(u, usersOrMap) {
  if (!u || u.role !== 'team_lead') return [];
  const direct = new Set(directManagerIdsOf(u, usersOrMap));
  return toIdList(u.tlOnlyManagerIds).filter((id) => direct.has(id));
}

function effectiveManagerIdsOf(u, usersOrMap) {
  if (!u) return [];
  const byId = userMap(usersOrMap);
  const out = [];
  const seen = new Set();
  const add = (id) => {
    if (!seen.has(id)) {
      seen.add(id);
      out.push(id);
    }
  };
  for (const id of directManagerIdsOf(u, byId)) add(id);
  if (u.role === 'employee') {
    for (const tlId of teamLeadIdsOf(u, byId)) {
      const tl = byId.get(tlId);
      if (tl) {
        const tlOnly = new Set(tlOnlyManagerIdsOf(tl, byId));
        for (const mgrId of directManagerIdsOf(tl, byId)) {
          if (!tlOnly.has(mgrId)) add(mgrId);
        }
      }
    }
  }
  return out;
}

function reportingSummary(u, usersOrMap) {
  const byId = userMap(usersOrMap);
  const teamLeadIds = teamLeadIdsOf(u, byId);
  const directManagerIds = directManagerIdsOf(u, byId);
  const tlOnlyManagerIds = tlOnlyManagerIdsOf(u, byId);
  const tlOnlySet = new Set(tlOnlyManagerIds);
  const managerIds = effectiveManagerIdsOf(u, byId);
  const teamLeadNames = teamLeadIds.map((id) => byId.get(id)?.name).filter(Boolean);
  const directManagerNames = directManagerIds.map((id) => byId.get(id)?.name).filter(Boolean);
  const managerNames = managerIds.map((id) => byId.get(id)?.name).filter(Boolean);

  let reportingLabel = '';
  if (u.role === 'employee' && teamLeadNames.length) {
    reportingLabel = `TL: ${teamLeadNames.join(', ')}`;
    if (managerNames.length) reportingLabel += ` (Mngr: ${managerNames.join(', ')})`;
  } else if (u.role === 'team_lead' && directManagerIds.length) {
    reportingLabel = directManagerIds
      .map((id) => {
        const name = byId.get(id)?.name;
        if (!name) return null;
        return tlOnlySet.has(id) ? `${name} (TL only)` : name;
      })
      .filter(Boolean)
      .join(', ');
  } else if (managerNames.length) {
    reportingLabel = managerNames.join(', ');
  }

  return {
    teamLeadIds,
    directManagerIds,
    tlOnlyManagerIds,
    managerIds,
    teamLeadNames,
    directManagerNames,
    managerNames,
    reportingLabel,
  };
}

// Whether `approver` is in the approval chain for `target` (ignoring requiresAdmin).
function isApproverFor(approver, target, usersOrMap) {
  if (!approver || !target || !approver.active || approver.id === target.id) return false;
  if (approver.role === 'admin' || approver.isOwner) return true;
  const byId = userMap(usersOrMap);
  if (approver.role === 'manager') {
    return effectiveManagerIdsOf(target, byId).includes(approver.id);
  }
  if (approver.role === 'team_lead') {
    return target.role === 'employee' && teamLeadIdsOf(target, byId).includes(approver.id);
  }
  return false;
}

function canDecideLeave(approver, requester, leave, usersOrMap) {
  if (!isApproverFor(approver, requester, usersOrMap)) return false;
  if (leave && leave.requiresAdmin && !(approver.role === 'admin' || approver.isOwner)) return false;
  return true;
}

function canViewLeaveData(viewer, target, usersOrMap) {
  if (!viewer || !target || !viewer.active) return false;
  if (viewer.id === target.id) return true;
  return isApproverFor(viewer, target, usersOrMap);
}

// Team members supervised by `viewer` (for My Team & Team Leave History).
function teamMembersFor(viewer, users) {
  if (!viewer || !viewer.active) return [];
  const byId = userMap(users);
  return (users || []).filter((u) => {
    if (!u.active || u.id === viewer.id) return false;
    if (viewer.role === 'admin') return directManagerIdsOf(u, byId).includes(viewer.id);
    if (viewer.role === 'manager') return effectiveManagerIdsOf(u, byId).includes(viewer.id);
    if (viewer.role === 'team_lead') {
      return (
        (u.role === 'employee' && teamLeadIdsOf(u, byId).includes(viewer.id)) ||
        directManagerIdsOf(u, byId).includes(viewer.id)
      );
    }
    return false;
  });
}

function sharesTeam(a, b, usersOrMap) {
  if (!a || !b || a.id === b.id) return false;
  const byId = userMap(usersOrMap);
  if (isApproverFor(a, b, byId) || isApproverFor(b, a, byId)) return true;

  const aTLs = new Set(teamLeadIdsOf(a, byId));
  if (teamLeadIdsOf(b, byId).some((id) => aTLs.has(id))) return true;

  const aMgrs = new Set(effectiveManagerIdsOf(a, byId));
  if (effectiveManagerIdsOf(b, byId).some((id) => aMgrs.has(id))) return true;

  return false;
}

function calendarVisibleUsers(viewer, users) {
  const byId = userMap(users);
  if (!viewer) return [];
  if (viewer.role === 'admin') return (users || []).filter((u) => u.active);

  if (viewer.role === 'manager') {
    return (users || []).filter(
      (u) => u.active && (u.id === viewer.id || effectiveManagerIdsOf(u, byId).includes(viewer.id))
    );
  }

  if (viewer.role === 'team_lead') {
    const myMgrs = new Set(directManagerIdsOf(viewer, byId));
    return (users || []).filter((u) => {
      if (!u.active) return false;
      if (u.id === viewer.id) return true;
      if (u.role === 'employee' && teamLeadIdsOf(u, byId).includes(viewer.id)) return true;
      if (myMgrs.has(u.id)) return true;
      if (u.role === 'team_lead' && directManagerIdsOf(u, byId).some((id) => myMgrs.has(id))) return true;
      return false;
    });
  }

  // Employee: themselves, their team leads, their managers, and teammates sharing a team lead or manager
  const myTLs = new Set(teamLeadIdsOf(viewer, byId));
  const myMgrs = new Set(effectiveManagerIdsOf(viewer, byId));
  return (users || []).filter((u) => {
    if (!u.active) return false;
    if (u.id === viewer.id) return true;
    if (myTLs.has(u.id) || myMgrs.has(u.id)) return true;
    if (teamLeadIdsOf(u, byId).some((id) => myTLs.has(id))) return true;
    if (effectiveManagerIdsOf(u, byId).some((id) => myMgrs.has(id))) return true;
    return false;
  });
}

function approverRecipients(requester, usersOrMap) {
  const byId = userMap(usersOrMap);
  const all = [...byId.values()];
  const teamLeads = teamLeadIdsOf(requester, byId)
    .map((id) => byId.get(id))
    .filter((u) => u && u.active);
  const managers = effectiveManagerIdsOf(requester, byId)
    .map((id) => byId.get(id))
    .filter((u) => u && u.active);
  const admins = all.filter((u) => u.active && u.role === 'admin');
  return { teamLeads, managers, admins };
}

function badReq(message) {
  const err = new Error(message);
  err.status = 400;
  return err;
}

/**
 * Validates and applies reporting fields (`role`, `managerId`, `managerIds`, `teamLeadIds`)
 * onto `user` and cleans up stale reverse references if the user's role changed.
 * Throws `{ status: 400, message }` on invalid assignments.
 */
function applyReportingUpdate(user, body, db, { isCreate = false } = {}) {
  const byId = userMap(db.users);
  const nextRole = body.role !== undefined ? body.role : user.role;
  if (!ROLES.includes(nextRole)) {
    throw badReq('Role must be admin, manager, team_lead or employee.');
  }
  if (!isCreate && user.isOwner && nextRole !== 'admin') {
    throw badReq('The owner must remain an admin.');
  }

  const hasTeamLeads = body.teamLeadIds !== undefined;
  const hasManagers = body.managerIds !== undefined || body.managerId !== undefined;

  let nextTeamLeadIds = hasTeamLeads
    ? toIdList(body.teamLeadIds)
    : (isCreate ? [] : (Array.isArray(user.teamLeadIds) ? toIdList(user.teamLeadIds) : []));

  let nextManagerIds;
  if (body.managerIds !== undefined) {
    nextManagerIds = toIdList(body.managerIds);
  } else if (body.managerId !== undefined) {
    nextManagerIds = toIdList(body.managerId);
  } else {
    nextManagerIds = isCreate ? [] : directManagerIdsOf(user, byId);
  }

  // Validate teamLeadIds
  if (nextRole !== 'employee') {
    nextTeamLeadIds = [];
  } else {
    for (const tlId of nextTeamLeadIds) {
      if (tlId === user.id) throw badReq('A user cannot be their own team lead.');
      const tl = byId.get(tlId);
      if (!tl) throw badReq('Team lead not found.');
      if (tl.role !== 'team_lead') throw badReq(`${tl.name} does not have the Team Lead role.`);
    }
  }

  // Validate managerIds (Admins & Owner access all data by default, so only Managers are selectable)
  for (const mid of nextManagerIds) {
    if (mid === user.id) throw badReq('A user cannot be their own manager.');
    const mgr = byId.get(mid);
    if (!mgr) throw badReq('Manager not found.');
    if (nextRole === 'team_lead' && mgr.role !== 'manager') {
      throw badReq(`A Team Lead can only be assigned under a Manager (${mgr.name} is ${roleLabel(mgr.role, mgr.isOwner)}). Admins and Owner have access by default.`);
    }
    if (nextRole === 'employee' && mgr.role !== 'manager') {
      // Allow legacy single managerId pointing to a team_lead only when teamLeadIds was not explicitly supplied
      if (!hasTeamLeads && body.managerId !== undefined && mgr.role === 'team_lead') {
        if (!nextTeamLeadIds.includes(mgr.id)) nextTeamLeadIds.push(mgr.id);
        nextManagerIds = nextManagerIds.filter((x) => x !== mgr.id);
      } else {
        throw badReq(`Direct manager must have the Manager role (${mgr.name} is ${roleLabel(mgr.role, mgr.isOwner)}). Admins and Owner have access by default.`);
      }
    }
    if (['manager', 'admin'].includes(nextRole) && !['manager', 'admin'].includes(mgr.role)) {
      throw badReq(`${mgr.name} cannot manage a ${roleLabel(nextRole)}.`);
    }
  }

  user.role = nextRole;
  user.teamLeadIds = nextTeamLeadIds;
  user.managerIds = nextManagerIds;
  user.managerId = nextManagerIds[0] ?? null;

  const mgrSet = new Set(nextManagerIds);
  if (nextRole !== 'team_lead') {
    user.tlOnlyManagerIds = [];
  } else if (body.tlOnlyManagerIds !== undefined) {
    user.tlOnlyManagerIds = toIdList(body.tlOnlyManagerIds).filter((id) => mgrSet.has(id));
  } else {
    user.tlOnlyManagerIds = toIdList(user.tlOnlyManagerIds).filter((id) => mgrSet.has(id));
  }

  // Clean up reverse links if this user's role changed away from team_lead or manager/admin
  if (!isCreate) {
    if (nextRole !== 'team_lead') {
      for (const other of db.users) {
        if (Array.isArray(other.teamLeadIds) && other.teamLeadIds.includes(user.id)) {
          other.teamLeadIds = other.teamLeadIds.filter((id) => id !== user.id);
        }
      }
    }
    if (!['manager', 'admin'].includes(nextRole)) {
      for (const other of db.users) {
        if (Array.isArray(other.managerIds) && other.managerIds.includes(user.id)) {
          other.managerIds = other.managerIds.filter((id) => id !== user.id);
          other.managerId = other.managerIds[0] ?? null;
        } else if (other.managerId === user.id) {
          other.managerId = null;
        }
        if (Array.isArray(other.tlOnlyManagerIds) && other.tlOnlyManagerIds.includes(user.id)) {
          other.tlOnlyManagerIds = other.tlOnlyManagerIds.filter((id) => id !== user.id);
        }
      }
    }
  }

  // Re-validate in case body omitted fields when role changed (e.g., team_lead had managerIds untouched)
  if (!hasManagers && nextRole === 'employee' && user.managerIds.length === 0 && user.managerId) {
    user.managerId = null;
  }
}

function cleanupDeletedUser(deletedUser, db) {
  const byId = userMap(db.users);
  const fallbackManagers = directManagerIdsOf(deletedUser, byId);
  for (const x of db.users) {
    if (x.id === deletedUser.id) continue;
    let changed = false;

    if (Array.isArray(x.teamLeadIds) && x.teamLeadIds.includes(deletedUser.id)) {
      x.teamLeadIds = x.teamLeadIds.filter((id) => id !== deletedUser.id);
      changed = true;
      // If an employee loses their only team lead and has no direct manager, re-parent to that TL's managers
      if (x.role === 'employee' && x.teamLeadIds.length === 0 && directManagerIdsOf(x, byId).length === 0 && fallbackManagers.length) {
        x.managerIds = [...fallbackManagers];
        x.managerId = x.managerIds[0] ?? null;
      }
    }

    if (Array.isArray(x.managerIds) && x.managerIds.includes(deletedUser.id)) {
      x.managerIds = x.managerIds.filter((id) => id !== deletedUser.id);
      if (x.managerIds.length === 0 && fallbackManagers.length) {
        x.managerIds = fallbackManagers.filter((id) => id !== x.id);
      }
      x.managerId = x.managerIds[0] ?? null;
      changed = true;
    } else if (x.managerId === deletedUser.id) {
      x.managerId = fallbackManagers.find((id) => id !== x.id) ?? null;
      if (x.managerId) x.managerIds = [x.managerId];
      else if (Array.isArray(x.managerIds)) x.managerIds = [];
      changed = true;
    }

    if (changed && x.managerIds) {
      x.managerId = x.managerIds[0] ?? null;
    }
    if (Array.isArray(x.tlOnlyManagerIds) && x.tlOnlyManagerIds.includes(deletedUser.id)) {
      x.tlOnlyManagerIds = x.tlOnlyManagerIds.filter((id) => id !== deletedUser.id);
    }
  }
}

module.exports = {
  ROLES,
  ROLE_LABEL,
  roleLabel,
  toIdList,
  teamLeadIdsOf,
  directManagerIdsOf,
  tlOnlyManagerIdsOf,
  effectiveManagerIdsOf,
  reportingSummary,
  isApproverFor,
  canDecideLeave,
  canViewLeaveData,
  teamMembersFor,
  sharesTeam,
  calendarVisibleUsers,
  approverRecipients,
  applyReportingUpdate,
  cleanupDeletedUser,
};
