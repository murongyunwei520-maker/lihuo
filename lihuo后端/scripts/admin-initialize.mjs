import { transaction, closeDatabase } from "../src/dal/index.ts";
import { bootstrapScope } from "../src/core/admin-login-factor.ts";
import { issueAdminGrant } from "../src/core/admin-authorization.ts";

// Run on the service host in a private operator terminal. Never send the token via email.
const username = process.argv[2];
if (!username || process.argv.length !== 3 || !process.stdout.isTTY) {
  console.error("请在受控交互终端执行 admin-initialize.mjs <已有管理员用户名>");
  process.exitCode = 1;
} else {
  try {
    const token = await transaction(async db => {
      const user = await db.queryOne(
        "SELECT id, username, password_hash FROM users WHERE username = ? AND role = 'admin' AND status = 'active' AND deleted_at IS NULL",
        [username], { lock: "update" },
      );
      if (!user || await db.queryOne("SELECT 1 FROM admin_factors WHERE user_id=?", [user.id])
          || await db.queryOne("SELECT 1 FROM admin_recoveries WHERE user_id=?", [user.id])) {
        throw Error("只允许尚未绑定且未处于恢复流程的有效管理员");
      }
      await db.execute("DELETE FROM admin_grants WHERE user_id=?", [user.id]);
      await db.execute("INSERT INTO audit_logs (user_id,action,target,detail,created_at) VALUES (?,?,?,?,?)",
        [user.id, "admin.initialize.issue", "user:" + user.id, "{}", Math.floor(Date.now()/1000)]);
      return issueAdminGrant(db, bootstrapScope(user));
    });
    console.log(token);
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  } finally {
    await closeDatabase();
  }
}

