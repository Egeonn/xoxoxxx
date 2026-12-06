/**
 * 库街区 Surge 自动签到脚本
 * 支持模块参数：
 * - cron: 自定义定时签到时间
 * - capture: 控制是否启用 Token 自动拦截（true/false）
 */

const STORE_KEY = "kuro_autosignin_auth";
const NOTIFY_TITLE = "库街区自动签到";

const API = {
  USER_MINE: "https://api.kurobbs.com/user/mineV2",
  FORUM_SIGN: "https://api.kurobbs.com/user/signIn",
  ROLE_LIST: "https://api.kurobbs.com/user/role/findRoleList",
  GAME_SIGN: "https://api.kurobbs.com/encourage/signIn/v2",
};

// 需要签到的游戏列表：3=鸣潮，2=战双帕弥什
const TARGET_GAMES = [
  { gameId: 3, name: "鸣潮" },
  { gameId: 2, name: "战双帕弥什" },
];

// ==================== 入口路由 ====================
if (typeof $request !== "undefined") {
  captureAuth();
} else {
  runCronSignIn();
}

// ==================== 模式一：自动拦截凭证 ====================
function captureAuth() {
  // 检查模块参数开关，关闭时直接静默放行
  if (!isCaptureEnabled()) {
    return $done({});
  }

  try {
    const headers = $request.headers || {};
    const token = getHeader(headers, "token");

    if (!token) {
      return $done({});
    }

    const newAuth = {
      token,
      devCode: getHeader(headers, "devCode") || "",
      distinct_id: getHeader(headers, "distinct_id") || "",
      source: getHeader(headers, "source") || "ios",
      version: getHeader(headers, "version") || "2.2.0",
      updatedAt: new Date().toISOString(),
    };

    const oldRaw = $persistentStore.read(STORE_KEY);
    const oldAuth = oldRaw ? JSON.parse(oldRaw) : null;

    if (!oldAuth || oldAuth.token !== newAuth.token) {
      $persistentStore.write(JSON.stringify(newAuth), STORE_KEY);
      $notification.post(
        NOTIFY_TITLE,
        "凭证获取成功",
        "已保存最新 Token，可在模块参数中将 capture 改为 false 关闭拦截"
      );
      console.log("[Kuro] 已更新并保存凭证");
    }
  } catch (err) {
    console.log(`[Kuro] 凭证捕获异常: ${err.message}`);
  } finally {
    $done({});
  }
}

// ==================== 模式二：每日定时签到 ====================
async function runCronSignIn() {
  const logs = [];
  let hasError = false;

  try {
    const authRaw = $persistentStore.read(STORE_KEY);
    if (!authRaw) {
      $notification.post(
        NOTIFY_TITLE,
        "未找到凭证",
        "请确认模块参数 capture 为 true，并打开库街区「我的」页面"
      );
      return;
    }

    const auth = JSON.parse(authRaw);
    const headers = buildHeaders(auth);

    // 1. 校验 Token 并获取 userId
    const mineRes = await postForm(API.USER_MINE, {}, headers);
    if (mineRes.code !== 200 || !mineRes.data?.mine?.userId) {
      throw new Error(`Token 已失效，请开启 capture 重新获取 (${mineRes.msg || mineRes.code})`);
    }
    const userId = mineRes.data.mine.userId;

    // 2. 社区每日签到
    const forumRes = await postForm(API.FORUM_SIGN, { gameId: 2 }, headers);
    if (forumRes.code === 200) {
      logs.push("社区签到：成功");
    } else if (forumRes.code === 1511) {
      logs.push("社区签到：今日已签");
    } else {
      logs.push(`社区签到：失败 (${forumRes.msg || forumRes.code})`);
      hasError = true;
    }

    await sleep(800);

    // 3. 遍历游戏并执行角色签到
    const reqMonth = String(new Date().getMonth() + 1).padStart(2, "0");

    for (const game of TARGET_GAMES) {
      const roleRes = await postForm(
        API.ROLE_LIST,
        { gameId: game.gameId },
        headers
      );

      if (roleRes.code !== 200 || !Array.isArray(roleRes.data)) {
        logs.push(`${game.name}：获取角色失败`);
        continue;
      }

      if (roleRes.data.length === 0) {
        continue;
      }

      for (const role of roleRes.data) {
        const signPayload = {
          gameId: game.gameId,
          serverId: role.serverId,
          roleId: role.roleId,
          userId: userId,
          reqMonth: reqMonth,
        };

        const signRes = await postForm(API.GAME_SIGN, signPayload, headers);
        const roleTag = `${game.name}(${role.roleName || role.roleId})`;

        if (signRes.code === 200) {
          logs.push(`${roleTag}：签到成功`);
        } else if (signRes.code === 1511) {
          logs.push(`${roleTag}：今日已签`);
        } else {
          logs.push(`${roleTag}：失败 (${signRes.msg || signRes.code})`);
          hasError = true;
        }

        await sleep(800);
      }
    }

    const subtitle = hasError ? "部分任务执行异常" : "全部签到完成";
    $notification.post(NOTIFY_TITLE, subtitle, logs.join("\n"));
    console.log(`[Kuro] 执行结果:\n${logs.join("\n")}`);
  } catch (err) {
    $notification.post(NOTIFY_TITLE, "执行失败", err.message);
    console.log(`[Kuro] 运行异常: ${err.message}`);
  } finally {
    $done();
  }
}

// ==================== 工具函数 ====================

function isCaptureEnabled() {
  if (typeof $argument === "undefined" || $argument === null || $argument === "") {
    return true;
  }
  const val = String($argument).trim().toLowerCase();
  return !["false", "0", "off", "no", "关闭", "否"].includes(val);
}

function buildHeaders(auth) {
  const headers = {
    "Content-Type": "application/x-www-form-urlencoded; charset=utf-8",
    token: auth.token,
    source: auth.source || "ios",
    version: auth.version || "2.2.0",
    "User-Agent": "KuroGameBox/2.2.0 (iPhone; iOS 17.0; Scale/3.00)",
  };
  if (auth.devCode) headers.devCode = auth.devCode;
  if (auth.distinct_id) headers.distinct_id = auth.distinct_id;
  return headers;
}

function getHeader(headers, targetKey) {
  const lower = targetKey.toLowerCase();
  for (const key of Object.keys(headers)) {
    if (key.toLowerCase() === lower) return headers[key];
  }
  return "";
}

function postForm(url, params, headers) {
  const body = Object.keys(params)
    .map((k) => `${encodeURIComponent(k)}=${encodeURIComponent(params[k])}`)
    .join("&");

  return new Promise((resolve, reject) => {
    $httpClient.post({ url, headers, body }, (error, response, data) => {
      if (error) return reject(new Error(`网络错误: ${error}`));
      try {
        resolve(JSON.parse(data));
      } catch (e) {
        reject(new Error(`响应解析失败 (HTTP ${response.status})`));
      }
    });
  });
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
