import express from 'express';
import cors from 'cors';
import http from 'http';
import { Server as SocketIOServer } from 'socket.io';
import sql from 'mssql';
import { exhibitBus } from './bus/exhibitBus';
import { passDao } from './dao/passDao';

const app = express();
const server = http.createServer(app);

const io = new SocketIOServer(server, {
  cors: {
    origin: '*',
    methods: ['GET', 'POST', 'PUT', 'DELETE'],
  },
});

const PORT = process.env.PORT || 3000;

app.use(cors());
app.use(express.json({ limit: '25mb' }));
app.use(express.urlencoded({ limit: '25mb', extended: true }));

const dbConfig: sql.config = {
  user: process.env.DB_USER || 'sa',
  password: process.env.DB_PASSWORD || '123456',
  server: process.env.DB_SERVER || 'localhost',
  port: Number(process.env.DB_PORT) || 1433,
  database: process.env.DB_NAME || 'MuseumDB',
  options: {
    encrypt: process.env.DB_ENCRYPT === 'true',
    trustServerCertificate: process.env.DB_TRUST_CERT !== 'false',
  },
};

const ONE_DAY_MS = 24 * 60 * 60 * 1000;

function isPassOlderThanOneDay(activationDate: any): boolean {
  if (!activationDate) return false;
  const activatedMs = new Date(activationDate).getTime();
  if (Number.isNaN(activatedMs)) return false;
  return Date.now() - activatedMs >= ONE_DAY_MS;
}

async function setPassStatusSQL(passId: string, newStatus: string, usedDevices?: number) {
  const pool = await sql.connect(dbConfig);
  const reqSql = pool
    .request()
    .input('PassID', sql.VarChar(20), passId)
    .input('Status', sql.NVarChar(50), newStatus);

  if (typeof usedDevices === 'number') {
    reqSql.input('UsedDevices', sql.Int, usedDevices);
    await reqSql.query(`
      UPDATE PassHistory
      SET Status = @Status, UsedDevices = @UsedDevices
      WHERE PassID = @PassID
    `);
  } else {
    await reqSql.query(`
      UPDATE PassHistory
      SET Status = @Status
      WHERE PassID = @PassID
    `);
  }
}

// Theo dõi heartbeat theo từng mã PIN (hỗ trợ cả nhiều thiết bị dùng chung 1 mã)
const activePinHeartbeats = new Map<string, { lastSeen: number; sessions: number }>();
const pendingReleaseTimers = new Map<string, ReturnType<typeof setTimeout>>();

function touchPinHeartbeat(passId: string, sessionDelta = 0) {
  const cleanId = String(passId || '').trim().toUpperCase();
  if (!cleanId) return;
  const existing = activePinHeartbeats.get(cleanId);
  const nextSessions = Math.max(1, (existing?.sessions || 0) + sessionDelta);
  activePinHeartbeats.set(cleanId, {
    lastSeen: Date.now(),
    sessions: nextSessions,
  });
}

// Tự động giải phóng thiết bị nếu quá 60 giây không nhận được tín hiệu keepalive
setInterval(() => {
  const now = Date.now();
  activePinHeartbeats.forEach(async (info, passId) => {
    if (now - info.lastSeen > 60000) {
      activePinHeartbeats.delete(passId);
      const releaseCount = Math.max(1, info.sessions);
      for (let i = 0; i < releaseCount; i++) {
        try {
          await passDao.releaseDevice(passId);
        } catch (_err) {}
      }
      io.emit('PASS_UPDATED', { passId });
      io.emit('LIVE_STATS_UPDATED');
    }
  });
}, 15000);

// Khởi tạo bảng & dữ liệu nền khi server khởi động
async function ensureAnalyticsSchema() {
  try {
    const pool = await sql.connect(dbConfig);
    await pool.request().query(`
      IF OBJECT_ID('dbo.AnalyticsEvents', 'U') IS NULL
      BEGIN
        CREATE TABLE dbo.AnalyticsEvents (
          EventID INT IDENTITY(1,1) PRIMARY KEY,
          EventType NVARCHAR(50) NOT NULL,
          ExhibitID NVARCHAR(50) NULL,
          LangCode VARCHAR(10) NULL,
          CreatedAt DATETIME NOT NULL DEFAULT GETDATE()
        );
      END
    `);

    await pool.request().query(`
      IF NOT EXISTS (SELECT 1 FROM dbo.SystemAnalytics)
      BEGIN
        INSERT INTO dbo.SystemAnalytics (TotalOnline, TotalGuests, LangVI, LangEN, LangFR, LangJA, LangKO)
        VALUES (0, 0, 0, 0, 0, 0, 0);
      END
    `);

    await pool.request().query(`
      IF COL_LENGTH('dbo.Exhibits', 'ReplayCount') IS NULL
      BEGIN
        ALTER TABLE dbo.Exhibits ADD ReplayCount INT NOT NULL DEFAULT 0;
      END
    `);

    await pool.request().query(`
      IF OBJECT_ID('dbo.PassHistory', 'U') IS NOT NULL
      BEGIN
        UPDATE dbo.PassHistory
        SET UsedDevices = 0,
            Status = CASE
              WHEN UPPER(ISNULL(Status, '')) = 'REVOKED' THEN 'REVOKED'
              WHEN ActivationDate IS NOT NULL AND DATEDIFF(SECOND, ActivationDate, GETDATE()) >= 86400 THEN 'MUST_CHANGE'
              WHEN UPPER(ISNULL(Status, '')) = 'MUST_CHANGE' THEN 'MUST_CHANGE'
              ELSE 'INACTIVE'
            END
        WHERE UsedDevices > 0 OR UPPER(ISNULL(Status, '')) = 'ACTIVE';
      END
    `);
  } catch (err) {
    console.error('Lỗi khởi tạo schema thống kê:', err);
  }
}

// Health check
app.get('/api/health', async (_req, res) => {
  try {
    await sql.connect(dbConfig);
    res.json({ status: 'OK', database: dbConfig.database, timestamp: new Date().toISOString() });
  } catch (err: any) {
    res.status(500).json({ status: 'ERROR', message: err.message });
  }
});

// ================= EXHIBITS API =================
app.get('/api/exhibits', async (_req, res) => {
  try {
    const data = await exhibitBus.getPublicExhibits();
    res.json(data);
  } catch (err: any) {
    res.status(500).json({ message: err.message || 'Lỗi tải danh sách hiện vật' });
  }
});

app.post('/api/exhibits', async (req, res) => {
  try {
    const created = await exhibitBus.createExhibit(req.body);
    io.emit('EXHIBITS_UPDATED', { action: 'CREATE', exhibit: created });
    res.status(201).json(created);
  } catch (err: any) {
    res.status(400).json({ message: err.message || 'Lỗi tạo hiện vật' });
  }
});

app.put('/api/exhibits/:id', async (req, res) => {
  try {
    const updated = await exhibitBus.updateExhibit(req.params.id, req.body);
    io.emit('EXHIBITS_UPDATED', { action: 'UPDATE', exhibit: updated });
    res.json(updated);
  } catch (err: any) {
    res.status(400).json({ message: err.message || 'Lỗi cập nhật hiện vật' });
  }
});

app.delete('/api/exhibits/:id', async (req, res) => {
  try {
    await exhibitBus.deleteExhibit(req.params.id);
    io.emit('EXHIBITS_UPDATED', { action: 'DELETE', id: req.params.id });
    res.json({ success: true });
  } catch (err: any) {
    res.status(400).json({ message: err.message || 'Lỗi xóa hiện vật' });
  }
});

// ================= PASSES & PIN API =================
app.get('/api/passes', async (_req, res) => {
  try {
    const passes = await passDao.getAllPassHistory();
    res.json(passes);
  } catch (err: any) {
    res.status(500).json({ message: err.message || 'Lỗi tải lịch sử mã PIN' });
  }
});

app.post('/api/passes/generate', async (req, res) => {
  try {
    const created = await passDao.createPass(req.body);
    io.emit('PASS_UPDATED', { pass: created });
    res.status(201).json(created);
  } catch (err: any) {
    res.status(400).json({ message: err.message || 'Lỗi sinh mã PIN' });
  }
});

app.post('/api/passes/buy', async (req, res) => {
  try {
    const { packageType, customerName, phone, email, paymentMethod } = req.body || {};
    const typeMap: Record<string, { passType: string; deviceLimit: number; fee: number }> = {
      SINGLE_VISITOR: { passType: 'Vé Lẻ', deviceLimit: 1, fee: 40000 },
      GROUP_VISITOR: { passType: 'Vé Nhóm (5 máy)', deviceLimit: 5, fee: 150000 },
    };
    const cfg = typeMap[String(packageType || 'SINGLE_VISITOR')] || typeMap.SINGLE_VISITOR;
    const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
    let pinCode = '';
    for (let i = 0; i < 6; i++) {
      pinCode += chars.charAt(Math.floor(Math.random() * chars.length));
    }

    const created = await passDao.createPass({
      passId: pinCode,
      passType: cfg.passType,
      deviceLimit: cfg.deviceLimit,
      fee: cfg.fee,
      customerName: customerName || 'Khách tham quan trực tuyến',
      phone: phone || '',
      email: email || '',
      paymentMethod: paymentMethod || 'QR_BANKING',
    });

    io.emit('PASS_UPDATED', { pass: created });
    res.status(201).json({
      success: true,
      pinCode,
      pass: created,
    });
  } catch (err: any) {
    res.status(400).json({ success: false, message: err.message || 'Lỗi mua vé trực tuyến' });
  }
});

app.post('/api/passes/verify', async (req, res) => {
  try {
    const { passId } = req.body || {};
    const cleanId = String(passId || '').trim().toUpperCase();
    if (!cleanId) {
      return res.status(400).json({ success: false, message: 'Vui lòng nhập mã PIN.' });
    }

    const historyBeforeVerify = await passDao.getAllPassHistory();
    const targetPass = historyBeforeVerify.find(
      (p: any) => String(p.PassID || '').trim().toUpperCase() === cleanId
    );

    if (targetPass) {
      const currentStatus = String(targetPass.Status || '').trim().toUpperCase();
      if (
        currentStatus === 'MUST_CHANGE' ||
        (currentStatus !== 'UNUSED' &&
          currentStatus !== 'REVOKED' &&
          isPassOlderThanOneDay(targetPass.ActivationDate))
      ) {
        await setPassStatusSQL(cleanId, 'MUST_CHANGE', 0);
        activePinHeartbeats.delete(cleanId);
        io.emit('PASS_UPDATED', { passId: cleanId });
        io.emit('LIVE_STATS_UPDATED');
        return res.status(400).json({
          success: false,
          requireNewPin: true,
          message:
            'Mã PIN đã sử dụng đủ 1 ngày và đã đăng xuất. Vui lòng đổi/nhập mã PIN mới để tiếp tục.',
        });
      }
    }

    if (pendingReleaseTimers.has(cleanId)) {
      clearTimeout(pendingReleaseTimers.get(cleanId)!);
      pendingReleaseTimers.delete(cleanId);
    }

    const result = await passDao.verifyAndActivatePass(cleanId);
    if (!result || result.valid === false) {
      return res.status(400).json({
        success: false,
        message: result?.message || 'Mã PIN không hợp lệ.',
      });
    }
    touchPinHeartbeat(cleanId, 1);
    io.emit('PASS_UPDATED', { passId: cleanId });
    io.emit('LIVE_STATS_UPDATED');
    res.json({ success: true, ...result });
  } catch (err: any) {
    res.status(400).json({ success: false, message: err.message || 'Mã PIN không hợp lệ.' });
  }
});

app.post('/api/passes/keepalive', async (req, res) => {
  try {
    const { passId } = req.body || {};
    const cleanId = String(passId || '').trim().toUpperCase();
    if (!cleanId) {
      return res.json({ valid: false, requireNewPin: false });
    }

    const allPasses = await passDao.getAllPassHistory();
    const currentPass = allPasses.find(
      (p: any) => String(p.PassID || '').trim().toUpperCase() === cleanId
    );

    const statusUpper = String(currentPass?.Status || '').trim().toUpperCase();
    const reachedOneDay = currentPass ? isPassOlderThanOneDay(currentPass.ActivationDate) : false;

    if (
      !currentPass ||
      statusUpper === 'REVOKED' ||
      statusUpper === 'EXPIRED' ||
      statusUpper === 'MUST_CHANGE' ||
      reachedOneDay
    ) {
      activePinHeartbeats.delete(cleanId);
      if (currentPass && reachedOneDay && statusUpper !== 'REVOKED') {
        await setPassStatusSQL(cleanId, 'MUST_CHANGE', 0);
        io.emit('PASS_UPDATED', { passId: cleanId });
        io.emit('LIVE_STATS_UPDATED');
      }
      return res.json({
        valid: false,
        requireNewPin: statusUpper === 'MUST_CHANGE' || reachedOneDay,
      });
    }

    if (statusUpper === 'INACTIVE' && Number(currentPass.UsedDevices) < Number(currentPass.DeviceLimit)) {
      await passDao.verifyAndActivatePass(cleanId);
      touchPinHeartbeat(cleanId, 1);
      io.emit('PASS_UPDATED', { passId: cleanId });
      io.emit('LIVE_STATS_UPDATED');
      return res.json({ valid: true, status: 'ACTIVE', requireNewPin: false });
    }

    touchPinHeartbeat(cleanId, 0);
    res.json({ valid: true, status: currentPass.Status, requireNewPin: false });
  } catch (err: any) {
    res.status(500).json({ valid: false, message: err.message });
  }
});

app.post('/api/passes/release', async (req, res) => {
  try {
    const { passId, immediate } = req.body || {};
    const cleanId = String(passId || '').trim().toUpperCase();
    if (!cleanId) {
      return res.json({ success: true, requireNewPin: false });
    }

    const allPasses = await passDao.getAllPassHistory();
    const releasedPass = allPasses.find(
      (p: any) => String(p.PassID || '').trim().toUpperCase() === cleanId
    );
    const reachedOneDay = releasedPass ? isPassOlderThanOneDay(releasedPass.ActivationDate) : false;
    const isRevoked = String(releasedPass?.Status || '').trim().toUpperCase() === 'REVOKED';

    if (immediate) {
      if (pendingReleaseTimers.has(cleanId)) {
        clearTimeout(pendingReleaseTimers.get(cleanId)!);
        pendingReleaseTimers.delete(cleanId);
      }
      activePinHeartbeats.delete(cleanId);
      await passDao.releaseDevice(cleanId);

      if (reachedOneDay && !isRevoked) {
        await setPassStatusSQL(cleanId, 'MUST_CHANGE', 0);
        io.emit('PASS_UPDATED', { passId: cleanId });
        io.emit('LIVE_STATS_UPDATED');
        return res.json({
          success: true,
          requireNewPin: true,
          message: 'Đã đăng xuất sau 1 ngày sử dụng. Lần đăng nhập tiếp theo cần đổi mã PIN mới.',
        });
      }

      io.emit('PASS_UPDATED', { passId: cleanId });
      io.emit('LIVE_STATS_UPDATED');
      return res.json({ success: true, requireNewPin: false });
    }

    if (pendingReleaseTimers.has(cleanId)) {
      clearTimeout(pendingReleaseTimers.get(cleanId)!);
    }

    const timer = setTimeout(async () => {
      pendingReleaseTimers.delete(cleanId);
      const hb = activePinHeartbeats.get(cleanId);
      if (!hb || Date.now() - hb.lastSeen > 25000) {
        activePinHeartbeats.delete(cleanId);
        try {
          await passDao.releaseDevice(cleanId);
          if (reachedOneDay && !isRevoked) {
            await setPassStatusSQL(cleanId, 'MUST_CHANGE', 0);
          }
          io.emit('PASS_UPDATED', { passId: cleanId });
          io.emit('LIVE_STATS_UPDATED');
        } catch (_err) {}
      }
    }, 8000);

    pendingReleaseTimers.set(cleanId, timer);
    res.json({ success: true, requireNewPin: reachedOneDay && !isRevoked });
  } catch (err: any) {
    res.status(400).json({ success: false, message: err.message });
  }
});

app.put('/api/passes/:id/revoke', async (req, res) => {
  try {
    const updated = await passDao.revokePass(req.params.id);
    const cleanId = String(req.params.id || '').trim().toUpperCase();
    activePinHeartbeats.delete(cleanId);
    io.emit('PASS_UPDATED', { passId: cleanId });
    io.emit('LIVE_STATS_UPDATED');
    res.json(updated);
  } catch (err: any) {
    res.status(400).json({ message: err.message || 'Lỗi thu hồi mã PIN' });
  }
});

// ================= ANALYTICS API =================
app.post('/api/analytics/event', async (req, res) => {
  try {
    const { eventType, exhibitId, langCode } = req.body || {};
    const cleanType = String(eventType || '').trim().toUpperCase();
    const cleanLang = String(langCode || 'VI').trim().toUpperCase();
    const cleanExhibitId = exhibitId ? String(exhibitId).trim() : null;

    if (!cleanType) {
      return res.status(400).json({ message: 'Thiếu eventType' });
    }

    const pool = await sql.connect(dbConfig);

    await pool
      .request()
      .input('EventType', sql.NVarChar(50), cleanType)
      .input('ExhibitID', sql.NVarChar(50), cleanExhibitId)
      .input('LangCode', sql.VarChar(10), cleanLang)
      .query(`
        INSERT INTO dbo.AnalyticsEvents (EventType, ExhibitID, LangCode, CreatedAt)
        VALUES (@EventType, @ExhibitID, @LangCode, GETDATE())
      `);

    if (cleanType === 'PLAY_START' && cleanExhibitId) {
      await pool
        .request()
        .input('ExhibitID', sql.NVarChar(50), cleanExhibitId)
        .query(`
          UPDATE dbo.Exhibits
          SET ViewCount = ISNULL(ViewCount, 0) + 1
          WHERE ExhibitID = @ExhibitID
        `);
    }

    if ((cleanType === 'REPLAY_EVENT' || cleanType === 'SEEK_BACKWARD') && cleanExhibitId) {
      await pool
        .request()
        .input('ExhibitID', sql.NVarChar(50), cleanExhibitId)
        .query(`
          UPDATE dbo.Exhibits
          SET ReplayCount = ISNULL(ReplayCount, 0) + 1
          WHERE ExhibitID = @ExhibitID
        `);
    }

    if (cleanType === 'LANGUAGE_CHANGE') {
      const langColMap: Record<string, string> = {
        VI: 'LangVI',
        EN: 'LangEN',
        FR: 'LangFR',
        JA: 'LangJA',
        KO: 'LangKO',
      };
      const colName = langColMap[cleanLang];
      if (colName) {
        await pool.request().query(`
          UPDATE dbo.SystemAnalytics
          SET ${colName} = ISNULL(${colName}, 0) + 1
        `);
      }
    }

    io.emit('LIVE_STATS_UPDATED');
    res.json({ success: true });
  } catch (err: any) {
    res.status(500).json({ message: err.message || 'Lỗi ghi nhận sự kiện thống kê' });
  }
});

app.get('/api/analytics/summary', async (req, res) => {
  try {
    const range = String(req.query.range || 'all').toLowerCase();
    let dateFilterSql = '';
    if (range === 'day' || range === 'today') {
      dateFilterSql = `WHERE CreatedAt >= DATEADD(day, -1, GETDATE())`;
    } else if (range === 'week' || range === '7d') {
      dateFilterSql = `WHERE CreatedAt >= DATEADD(day, -7, GETDATE())`;
    }

    const pool = await sql.connect(dbConfig);

    const onlineRes = await pool.request().query(`
      SELECT ISNULL(SUM(CASE WHEN UPPER(ISNULL(Status, '')) = 'ACTIVE' THEN ISNULL(UsedDevices, 0) ELSE 0 END), 0) AS TotalOnline
      FROM dbo.PassHistory
    `);
    const totalOnline = Number(onlineRes.recordset[0]?.TotalOnline || 0);

    let totalGuests = 0;
    io.sockets.sockets.forEach((sock) => {
      if (String(sock.data?.role || '').toUpperCase() === 'GUEST') {
        totalGuests += 1;
      }
    });

    const langRes = await pool.request().query(`
      SELECT
        SUM(CASE WHEN UPPER(ISNULL(LangCode, 'VI')) = 'VI' THEN 1 ELSE 0 END) AS LangVI,
        SUM(CASE WHEN UPPER(ISNULL(LangCode, 'VI')) = 'EN' THEN 1 ELSE 0 END) AS LangEN,
        SUM(CASE WHEN UPPER(ISNULL(LangCode, 'VI')) = 'FR' THEN 1 ELSE 0 END) AS LangFR,
        SUM(CASE WHEN UPPER(ISNULL(LangCode, 'VI')) = 'JA' THEN 1 ELSE 0 END) AS LangJA,
        SUM(CASE WHEN UPPER(ISNULL(LangCode, 'VI')) = 'KO' THEN 1 ELSE 0 END) AS LangKO
      FROM dbo.AnalyticsEvents
      ${dateFilterSql}
    `);

    const topPlaysRes = await pool.request().query(`
      SELECT TOP 10
        e.ExhibitID,
        e.ExhibitCode,
        e.Title_VI,
        e.ZoneName,
        COUNT(a.EventID) AS PlayCount
      FROM dbo.AnalyticsEvents a
      INNER JOIN dbo.Exhibits e ON e.ExhibitID = a.ExhibitID
      WHERE a.EventType = 'PLAY_START'
      ${dateFilterSql ? dateFilterSql.replace('WHERE ', 'AND a.') : ''}
      GROUP BY e.ExhibitID, e.ExhibitCode, e.Title_VI, e.ZoneName
      ORDER BY PlayCount DESC
    `);

    const replayRes = await pool.request().query(`
      SELECT TOP 10
        e.ExhibitID,
        e.ExhibitCode,
        e.Title_VI,
        SUM(CASE WHEN a.EventType = 'REPLAY_EVENT' THEN 1 ELSE 0 END) AS ReplayCount,
        SUM(CASE WHEN a.EventType = 'SEEK_BACKWARD' THEN 1 ELSE 0 END) AS SeekBackwardCount,
        COUNT(a.EventID) AS TotalReplayEvents
      FROM dbo.AnalyticsEvents a
      INNER JOIN dbo.Exhibits e ON e.ExhibitID = a.ExhibitID
      WHERE a.EventType IN ('REPLAY_EVENT', 'SEEK_BACKWARD')
      ${dateFilterSql ? dateFilterSql.replace('WHERE ', 'AND a.') : ''}
      GROUP BY e.ExhibitID, e.ExhibitCode, e.Title_VI
      ORDER BY TotalReplayEvents DESC
    `);

    const langRow = langRes.recordset[0] || {};
    res.json({
      liveStats: {
        TotalOnline: totalOnline,
        TotalGuests: totalGuests,
        LangVI: Number(langRow.LangVI || 0),
        LangEN: Number(langRow.LangEN || 0),
        LangFR: Number(langRow.LangFR || 0),
        LangJA: Number(langRow.LangJA || 0),
        LangKO: Number(langRow.LangKO || 0),
      },
      topExhibits: topPlaysRes.recordset || [],
      replayStats: replayRes.recordset || [],
    });
  } catch (err: any) {
    res.status(500).json({ message: err.message || 'Lỗi tải báo cáo thống kê' });
  }
});

// ================= SOCKET.IO REALTIME =================
io.on('connection', (socket) => {
  const initialRole = String(socket.handshake.query?.role || 'GUEST').toUpperCase();
  socket.data.role = initialRole;
  io.emit('LIVE_STATS_UPDATED');

  socket.on('UPDATE_ROLE', (payload: any) => {
    const nextRole = String(payload?.role || payload || 'GUEST').toUpperCase();
    socket.data.role = nextRole;
    io.emit('LIVE_STATS_UPDATED');
  });

  socket.on('disconnect', () => {
    io.emit('LIVE_STATS_UPDATED');
  });
});

ensureAnalyticsSchema().finally(() => {
  server.listen(PORT, () => {
    console.log(`🚀 Server đang chạy tại: http://localhost:${PORT}`);
    console.log(`✅ Đã kết nối SQL Server (${dbConfig.database}) thành công!`);
  });
});
