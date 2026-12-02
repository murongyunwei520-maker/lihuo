# PostgreSQL 增量迁移

baseline 之后的schema 变更放这里，命名规则：`NNNN_简短说明.sql`（4 位数字，从 `0002` 开始）。

约定：

- **不要修改已经执行过的迁移文件**。`migration-runner` 会比对 checksum，改动历史迁移会直接报错并中止，
  正确做法是新增一个迁移。
- 每个迁移在**独立事务**里执行（PostgreSQL 的 DDL 是事务性的），失败整体回滚，不会留下半张表。
- 迁移里不要写 `DROP TABLE` / `DELETE` 这类会动数据的语句；确需清理数据时单独评审。
- 执行方式：

  ```bash
  npm run db:status    # 看当前版本与待执行列表
  npm run db:migrate   # 执行待执行迁移（advisory lock 互斥）
  npm run db:check     # 完整性检查（checksum 漂移、失败记录、待执行项）
  ```

- 应用启动时**不会**自动迁移，除非显式设置 `LIHUO_DB_AUTO_MIGRATE=true`；
  有未执行迁移时服务会拒绝启动并提示先执行 `npm run db:migrate`。
