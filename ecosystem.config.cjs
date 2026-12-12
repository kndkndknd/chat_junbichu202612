/**
 * pm2 用設定。`pnpm start` から startOrReload で読み込まれる。
 * backend は in-memory state と WebSocket を 1 プロセスで持つため fork 1 個で動かす
 * （cluster モードにしない）。
 */
module.exports = {
  apps: [
    {
      name: "chat",
      cwd: __dirname,
      script: "packages/backend/dist/app.js",
      interpreter: "node",
      instances: 1,
      exec_mode: "fork",
      autorestart: true,
      restart_delay: 3000,
      max_restarts: 10,
      time: true,
      env: {
        NODE_ENV: "production",
      },
    },
  ],
};
