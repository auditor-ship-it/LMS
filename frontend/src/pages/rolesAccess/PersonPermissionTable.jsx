import { DataGrid, EmptyState } from '../../components/ui/index.js';
import styles from './RolesAccessPage.module.css';

/**
 * One email's full permission set, Read + Write as two separate columns per
 * row — the per-person counterpart to PermissionGrid's wide one-column-per-
 * email grid. Added 2026-12-05 (explicit request: "individual table all name
 * dikho ek name click kiya tho read write and access, same access rahega") —
 * the wide grid scales badly past a dozen emails (columns scroll off-screen,
 * truncated headers), so this view picks ONE email at a time and lays its
 * permissions out as rows instead, with room for both bits per key.
 *
 * Reads/writes the EXACT SAME backend data as PermissionGrid (same
 * emailPerms[email].perms/.permsRead, same onToggle -> setEmailPermission) —
 * this is a different presentation of the same access, not a separate grant:
 * ticking Write here is identical to ticking the single checkbox in the wide
 * Access Grid tab for this email/key, and vice versa.
 */
export function PersonPermissionTable({ email, permKeys, acct, onToggle }) {
  if (!email) return <EmptyState message="Pick a name" hint="Select an email from the list to see and edit its access" />;

  const a = acct || { allAccess: false, perms: {}, permsRead: {} };
  const rows = [{ key: 'allAccess', label: 'All Access', isAllAccess: true }, ...permKeys];

  return (
    <DataGrid
      bodyMaxHeight="min(62vh, calc(100vh - 340px))"
      headers={['What they can do', 'Read', 'Write']}
      rows={rows}
      rowKey={(r) => r.key}
      renderRow={(_, r) => {
        if (r.isAllAccess) {
          return (
            <>
              <td className={styles.rowLabelCell}>
                {r.label}
                <span className={styles.rowLabelHint}>Bypasses everything below (read + write)</span>
              </td>
              <td className={styles.checkCell}>—</td>
              <td className={styles.checkCell}>
                <input
                  type="checkbox"
                  checked={!!a.allAccess}
                  onChange={(e) => onToggle(email, 'allAccess', e.target.checked, 'write')}
                />
              </td>
            </>
          );
        }
        const disabled = !!a.allAccess;
        const writeChecked = disabled || !!a.perms?.[r.key];
        const readChecked = disabled || writeChecked || !!a.permsRead?.[r.key];
        return (
          <>
            <td className={styles.rowLabelCell}>{r.label}</td>
            <td className={styles.checkCell}>
              <input
                type="checkbox"
                checked={readChecked}
                disabled={disabled || writeChecked}
                title={disabled ? 'Covered by All Access' : writeChecked ? 'Already has full (write) access' : undefined}
                onChange={(e) => onToggle(email, r.key, e.target.checked, 'read')}
              />
            </td>
            <td className={styles.checkCell}>
              <input
                type="checkbox"
                checked={writeChecked}
                disabled={disabled}
                title={disabled ? 'Covered by All Access' : undefined}
                onChange={(e) => onToggle(email, r.key, e.target.checked, 'write')}
              />
            </td>
          </>
        );
      }}
    />
  );
}

/** Sidebar visibility for ONE email — same data/handler as SidebarGrid's
 *  wide one-column-per-email grid (onToggleSidebar), just laid out as a
 *  single column so it fits next to PersonPermissionTable above. Added
 *  2026-12-05 (explicit request: "sidebar access bhi isi mein show kardo"). */
export function PersonSidebarTable({ email, sidebarKeys, vis, onToggle }) {
  if (!email) return null;
  const v = vis || {};

  return (
    <DataGrid
      bodyMaxHeight="min(62vh, calc(100vh - 340px))"
      headers={['Menu item', 'Visible']}
      rows={sidebarKeys}
      rowKey={(r) => r.key}
      renderRow={(_, r) => (
        <>
          <td className={styles.rowLabelCell}>{r.label}</td>
          <td className={styles.checkCell}>
            <input
              type="checkbox"
              checked={!!v[r.key]}
              onChange={(e) => onToggle(email, r.key, r.label, e.target.checked)}
            />
          </td>
        </>
      )}
    />
  );
}
