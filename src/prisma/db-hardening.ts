import type { PrismaClient } from "@prisma/client"

import { BUILT_IN_ROLES, PERMISSIONS } from "../common/permissions"

// Run at every start-up (and by the seed). Both steps are safe to repeat.
//
// 1. The change log is append-only: a trigger refuses UPDATE and DELETE on audit_event, whoever asks.
//    For full protection on the live system, also run the app as a database user without TRUNCATE rights.
// 2. The permission catalogue in the database follows src/common/permissions.ts: new keys are added, labels
//    updated, and keys taken out of the code are marked retired (never deleted, so role history stays readable).
// 3. The knowledge base keeps its history: a saved fact's value, source and evidence can't be changed (a new
//    version is added instead), and facts and dossiers are never deleted. Skipped until the migration has created
//    the tables. (Only triggers here: an index made outside Prisma's migrations would look like drift to it.)

const APPEND_ONLY_SQL = [
  `CREATE OR REPLACE FUNCTION audit_event_append_only() RETURNS trigger AS $$
   BEGIN
     RAISE EXCEPTION 'audit_event is append-only: % is not allowed', TG_OP;
   END;
   $$ LANGUAGE plpgsql`,
  // PostgreSQL 14 or later.
  `CREATE OR REPLACE TRIGGER audit_event_no_change BEFORE UPDATE OR DELETE ON audit_event
   FOR EACH ROW EXECUTE FUNCTION audit_event_append_only()`,
]

const KNOWLEDGE_SQL = [
  `CREATE OR REPLACE FUNCTION fact_keep_history() RETURNS trigger AS $$
   BEGIN
     IF TG_OP = 'DELETE' THEN
       RAISE EXCEPTION 'facts are never deleted';
     END IF;
     IF NEW.value IS DISTINCT FROM OLD.value OR NEW.source IS DISTINCT FROM OLD.source
        OR NEW.evidence_date IS DISTINCT FROM OLD.evidence_date OR NEW.brand_id IS DISTINCT FROM OLD.brand_id
        OR NEW.fact_key IS DISTINCT FROM OLD.fact_key OR NEW.entered_by_id IS DISTINCT FROM OLD.entered_by_id
        OR NEW.entered_at IS DISTINCT FROM OLD.entered_at THEN
       RAISE EXCEPTION 'a saved fact can''t be changed: add a new version instead';
     END IF;
     RETURN NEW;
   END;
   $$ LANGUAGE plpgsql`,
  `CREATE OR REPLACE TRIGGER fact_keep_history BEFORE UPDATE OR DELETE ON fact FOR EACH ROW EXECUTE FUNCTION fact_keep_history()`,
  `CREATE OR REPLACE FUNCTION dossier_no_delete() RETURNS trigger AS $$
   BEGIN
     RAISE EXCEPTION 'dossiers are archived, never deleted';
   END;
   $$ LANGUAGE plpgsql`,
  `CREATE OR REPLACE TRIGGER dossier_no_delete BEFORE DELETE ON dossier FOR EACH ROW EXECUTE FUNCTION dossier_no_delete()`,
]

// 4. Email templates keep their history: an approved (or replaced, or discarded) version's wording can't be changed,
//    and templates, versions and matrix rules are never deleted.
const TEMPLATES_SQL = [
  `CREATE OR REPLACE FUNCTION template_version_keep() RETURNS trigger AS $$
   BEGIN
     IF TG_OP = 'DELETE' THEN
       RAISE EXCEPTION 'template versions are kept, never deleted';
     END IF;
     IF OLD.status <> 'draft' AND (NEW.steps IS DISTINCT FROM OLD.steps OR NEW.opening_fallback IS DISTINCT FROM OLD.opening_fallback) THEN
       RAISE EXCEPTION 'version % is %: its wording can''t change (save a new draft instead)', OLD.version, OLD.status;
     END IF;
     RETURN NEW;
   END;
   $$ LANGUAGE plpgsql`,
  `CREATE OR REPLACE TRIGGER template_version_keep BEFORE UPDATE OR DELETE ON email_template_version FOR EACH ROW EXECUTE FUNCTION template_version_keep()`,
  `CREATE OR REPLACE FUNCTION template_no_delete() RETURNS trigger AS $$
   BEGIN
     RAISE EXCEPTION '% rows are archived or removed, never deleted', TG_TABLE_NAME;
   END;
   $$ LANGUAGE plpgsql`,
  `CREATE OR REPLACE TRIGGER email_template_no_delete BEFORE DELETE ON email_template FOR EACH ROW EXECUTE FUNCTION template_no_delete()`,
  `CREATE OR REPLACE TRIGGER template_rule_no_delete BEFORE DELETE ON template_rule FOR EACH ROW EXECUTE FUNCTION template_no_delete()`,
]

export async function hardenDatabase(prisma: PrismaClient) {
  for (const sql of APPEND_ONLY_SQL) await prisma.$executeRawUnsafe(sql)
  const [{ ready }] = await prisma.$queryRaw<{ ready: boolean }[]>`SELECT to_regclass('public.fact') IS NOT NULL AND to_regclass('public.dossier') IS NOT NULL AS ready`
  if (ready) for (const sql of KNOWLEDGE_SQL) await prisma.$executeRawUnsafe(sql)
  const [{ templates }] = await prisma.$queryRaw<{ templates: boolean }[]>`SELECT to_regclass('public.email_template_version') IS NOT NULL AND to_regclass('public.template_rule') IS NOT NULL AS templates`
  if (templates) for (const sql of TEMPLATES_SQL) await prisma.$executeRawUnsafe(sql)
}

export async function syncPermissionCatalogue(prisma: PrismaClient) {
  const known = new Set<string>()
  for (const [i, p] of PERMISSIONS.entries()) {
    known.add(p.key)
    const data = { groupName: p.group, label: p.label, description: p.description, sortOrder: i, retiredAt: p.retired ? new Date() : null }
    await prisma.permission.upsert({ where: { key: p.key }, create: { key: p.key, ...data }, update: data })
  }
  await prisma.permission.updateMany({ where: { key: { notIn: [...known] }, retiredAt: null }, data: { retiredAt: new Date() } })
  await addNewBuiltInRoles(prisma)
}

/**
 * Built-in roles added after the first seed (for now, Task assignee): created once, if missing. Roles that exist are
 * never changed here; they're edited in Settings → Roles & permissions.
 */
const LATER_ROLES = ["Task assignee"]
async function addNewBuiltInRoles(prisma: PrismaClient) {
  for (const r of BUILT_IN_ROLES.filter((x) => LATER_ROLES.includes(x.name))) {
    const existing = await prisma.role.findFirst({ where: { name: r.name, builtIn: true }, include: { permissions: true } })
    if (existing) {
      // Task assignee as first made (15 Dec) also had "View brands and people", which shows every record. If nobody
      // has changed the role since, it's narrowed to its tasks once; a role someone edited is left as they set it.
      const keys = existing.permissions.map((p) => p.permissionKey).sort().join(",")
      if (r.name === "Task assignee" && existing.version === 1 && keys === "records.view,work.tasks") {
        await prisma.$transaction(async (tx) => {
          await tx.rolePermission.delete({ where: { roleId_permissionKey: { roleId: existing.id, permissionKey: "records.view" } } })
          await tx.role.update({ where: { id: existing.id }, data: { description: r.description, version: { increment: 1 } } })
          await tx.auditEvent.create({ data: { actorLabel: "System", section: "Roles & permissions", action: `Task assignee: took away "View brands and people" (they see only their own tasks)`, entityType: "role", entityId: existing.id, before: "records.view, work.tasks", after: "work.tasks" } })
        })
      }
      continue
    }
    const keys = r.permissions === "all" ? PERMISSIONS.filter((p) => !p.retired).map((p) => p.key) : r.permissions
    await prisma.$transaction(async (tx) => {
      const role = await tx.role.create({ data: { name: r.name, description: r.description, builtIn: true } })
      await tx.rolePermission.createMany({ data: keys.map((k) => ({ roleId: role.id, permissionKey: k })) })
      await tx.auditEvent.create({ data: { actorLabel: "System", section: "Roles & permissions", action: `Added the role ${r.name}`, entityType: "role", entityId: role.id, after: keys.join(", ") } })
    })
  }
}
