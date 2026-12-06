/**
 * Shared in-memory SQLite UPDATE helper for index-management control-plane gateway fixtures.
 */
export function updateSqliteSystemTableRow(db, tableName, whereClause = {}, data = {}) {
  const setEntries = Object.entries(data);
  const whereEntries = Object.entries(whereClause);
  const setSql = setEntries.map(([col]) => `${col} = ?`).join(', ');
  const whereParts = [];
  const params = setEntries.map(([, val]) => val);
  for (const [col, val] of whereEntries) {
    if (val === null) {
      whereParts.push(`${col} IS NULL`);
    } else {
      whereParts.push(`${col} = ?`);
      params.push(val);
    }
  }
  const sql = `UPDATE ${tableName} SET ${setSql}` +
    (whereParts.length > 0 ? ` WHERE ${whereParts.join(' AND ')}` : '');
  const info = db.prepare(sql).run(...params);
  return {success: true, affectedRows: info.changes};
}
