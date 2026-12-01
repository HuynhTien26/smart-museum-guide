/**
 * apps/api-backend/src/server.ts
 * Cổng API & WebSocket xử lý các yêu cầu từ Mobile App và Web Dashboard
 */
import express, { Request, Response } from 'express';
import cors from 'cors';
import dotenv from 'dotenv';
dotenv.config();
import { Server } from 'socket.io';
import http from 'http';
import sql from 'mssql';

import { exhibitBus } from './bus/exhibitBus';
import { passDao } from './dao/passDao';

const app = express();
const PORT = process.env.PORT || 3000;

const dbConfig: sql.config = {
  user: process.env.DB_USER || 'sa',
  password: process.env.DB_PASSWORD || 'Museum@Admin2026!',
  server: process.env.DB_SERVER || '127.0.0.1',
  port: Number(process.env.DB_PORT) || 1433,
  database: process.env.DB_NAME || 'MuseumDB',
  pool: {
    max: 15,
    min: 0,
    idleTimeoutMillis: 30000,
  },
  options: {
    encrypt: process.env.DB_ENCRYPT === 'true',
    trustServerCertificate: process.env.DB_TRUST_CERT !== 'false',
  },
};

let sharedPool: sql.ConnectionPool | null = null;
let poolPromise: Promise<sql.ConnectionPool> | null = null;

async function getDbPool(): Promise<sql.ConnectionPool> {
  if (sharedPool && sharedPool.connected) {
    return sharedPool;
  }
  if (!poolPromise) {
    poolPromise = new sql.ConnectionPool(dbConfig)
      .connect()
      .then((pool) => {
        sharedPool = pool;
        poolPromise = null;
        pool.on('error', () => {
          sharedPool = null;
        });
        return pool;
      })
      .catch((err) => {
        sharedPool = null;
        poolPromise = null;
        throw err;
      });
  }
  return poolPromise;
}

const ONE_DAY_MS = 24 * 60 * 60 * 1000;

function isPassOlderThanOneDay(activationDate: any): boolean {
  if (!activationDate) return false;
  const activatedMs = new Date(activationDate).getTime();
  if (Number.isNaN(activatedMs)) return false;
  return Date.now() - activatedMs >= ONE_DAY_MS;
}

function generateRandomPin(): string {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let pin = '';
  for (let i = 0; i < 6; i++) {
    pin += chars.charAt(Math.floor(Math.random() * chars.length));
  }
  return pin;
}

async function setPassStatusSQL(passId: string, newStatus: string, usedDevices?: number) {
  const pool = await getDbPool();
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

async function rotateExpiredPinAfterLogout(oldPass: any, userIp: string): Promise<string> {
  const pool = await getDbPool();
  let newPin = generateRandomPin();

  for (let attempt = 0; attempt < 10; attempt++) {
    const existsCheck = await pool
      .request()
      .input('PassID', sql.VarChar(20), newPin)
      .query(`SELECT 1 FROM PassHistory WHERE PassID = @PassID`);
    if (existsCheck.recordset.length === 0) break;
    newPin = generateRandomPin();
  }

  await passDao.createPass(
    newPin,
    Number(oldPass.Amount ?? 50000),
    userIp || oldPass.UserIP || '127.0.0.1',
    oldPass.PackageType || 'Vé Khách Lẻ (Đổi PIN sau 1 ngày)',
    Number(oldPass.ParticipantCount || 1),
    Number(oldPass.DeviceLimit || 1)
  );

  await setPassStatusSQL(oldPass.PassID, 'REVOKED', 0);
  return newPin;
}

const server = http.createServer(app);
const io = new Server(server, {
  cors: {
    origin: '*',
    methods: ['GET', 'POST', 'PUT', 'DELETE'],
  },
});

app.use(cors());
app.use(express.json({ limit: '50mb' }));
app.use(express.urlencoded({ limit: '50mb', extended: true }));

async function updateSQLGuestCount(count: number) {
  try {
    const pool = await getDbPool();
    await pool
      .request()
      .input('count', sql.Int, count)
      .query(`UPDATE SystemAnalytics SET LiveGuestCount = @count WHERE ID = 1;`);
  } catch (err) {
    console.error('Lỗi lưu khách vãng lai xuống SQL:', err);
  }
}

io.on('connection', (socket) => {
  socket.data.role = socket.handshake.query.role || 'ADMIN';
  socket.data.tabId = socket.handshake.query.tabId || socket.id;

  const broadcastGuestCount = () => {
    const uniqueGuests = new Set<string>();
    io.sockets.sockets.forEach((s) => {
      if (s.data.role === 'GUEST') {
        uniqueGuests.add(s.data.tabId);
      }
    });

    void updateSQLGuestCount(uniqueGuests.size);
    io.emit('UPDATE_CONNECTIONS', { total: uniqueGuests.size });
  };

  broadcastGuestCount();

  socket.on('UPDATE_ROLE', (data: { role: string; tabId?: string }) => {
    socket.data.role = data.role;
    if (data.tabId) socket.data.tabId = data.tabId;
    broadcastGuestCount();
  });

  socket.on('disconnect', () => {
    broadcastGuestCount();
  });
});

const pendingReleaseTimers = new Map<string, NodeJS.Timeout>();
const activePinHeartbeats = new Map<string, { lastSeen: number; sessions: number }>();

function touchPinHeartbeat(passId: string, deltaSessions = 0) {
  const cleanId = String(passId || '').trim().toUpperCase();
  if (!cleanId) return;
  const current = activePinHeartbeats.get(cleanId) || { lastSeen: Date.now(), sessions: 0 };
  current.lastSeen = Date.now();
  current.sessions = Math.max(0, current.sessions + deltaSessions);
  if (current.sessions === 0 && deltaSessions < 0) {
    activePinHeartbeats.delete(cleanId);
  } else {
    activePinHeartbeats.set(cleanId, current);
  }
}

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
    }
  });
}, 15000);

// ==========================================
// CÁC API CỦA HỆ THỐNG
// ==========================================

app.get('/api/health', async (_req: Request, res: Response) => {
  try {
    await getDbPool();
    res.json({ status: 'OK', database: dbConfig.database, message: 'API Backend đang hoạt động!' });
  } catch (err: any) {
    res.status(500).json({ status: 'ERROR', message: err.message });
  }
});

app.get('/api/passes/history', async (_req: Request, res: Response) => {
  try {
    const history = await passDao.getAllPassHistory();
    res.json(history);
  } catch (error) {
    res.status(500).json({ error: 'Lỗi tải lịch sử' });
  }
});

app.get('/api/passes', async (_req: Request, res: Response) => {
  try {
    const history = await passDao.getAllPassHistory();
    res.json(history);
  } catch (error) {
    res.status(500).json({ error: 'Lỗi tải lịch sử' });
  }
});

app.get('/api/statistics/payments', async (_req: Request, res: Response) => {
  try {
    const stats = await passDao.get7DayPaymentStats();
    res.json(stats);
  } catch (error) {
    res.status(500).json({ error: 'Lỗi server khi tải thống kê' });
  }
});

app.get('/api/exhibits', async (_req: Request, res: Response) => {
  try {
    const data = await exhibitBus.getPublicExhibits();
    res.json(data);
  } catch (error) {
    res.status(500).json({ error: 'Lỗi server khi lấy dữ liệu hiện vật' });
  }
});

app.post('/api/exhibits', async (req: Request, res: Response) => {
  try {
    await exhibitBus.createExhibit(req.body);
    io.emit('EXHIBITS_UPDATED', { action: 'CREATE' });
    res.status(201).json({ success: true, message: 'Đã thêm hiện vật' });
  } catch (error) {
    res.status(500).json({ error: 'Lỗi server khi thêm hiện vật' });
  }
});

app.delete('/api/exhibits/all', async (_req: Request, res: Response) => {
  try {
    await exhibitBus.deleteAllExhibits();
    io.emit('EXHIBITS_UPDATED', { action: 'DELETE_ALL' });
    res.json({ message: 'Đã xóa toàn bộ hiện vật!' });
  } catch (err) {
    res.status(500).json({ error: 'Lỗi khi xóa toàn bộ hiện vật' });
  }
});

app.put('/api/exhibits/:id', async (req: Request, res: Response) => {
  try {
    await exhibitBus.updateExhibit(req.params.id as string, req.body);
    io.emit('EXHIBITS_UPDATED', { action: 'UPDATE', id: req.params.id });
    res.json({ success: true, message: 'Đã cập nhật hiện vật' });
  } catch (error) {
    res.status(500).json({ error: 'Lỗi server khi sửa hiện vật' });
  }
});

app.delete('/api/exhibits/:id', async (req: Request, res: Response) => {
  try {
    await exhibitBus.deleteExhibit(req.params.id as string);
    io.emit('EXHIBITS_UPDATED', { action: 'DELETE', id: req.params.id });
    res.json({ success: true, message: 'Đã xóa hiện vật' });
  } catch (error) {
    res.status(500).json({ error: 'Lỗi server khi xóa hiện vật' });
  }
});

app.post('/api/passes/buy', async (req: Request, res: Response) => {
  try {
    const passId = req.body?.passId || generateRandomPin();
    const amount = req.body?.amount ?? 50000;
    const packageType = req.body?.packageType || 'Vé Khách Lẻ (Online QR)';
    const participantCount = req.body?.participantCount || 1;
    const deviceLimit = req.body?.deviceLimit || 1;
    const userIp = req.ip || req.socket.remoteAddress || '127.0.0.1';

    const savedPass = await passDao.createPass(
      passId,
      amount,
      userIp,
      packageType,
      participantCount,
      deviceLimit
    );
    io.emit('PASS_UPDATED', { passId });
    res.json({ success: true, message: 'Thanh toán thành công', data: savedPass });
  } catch (error) {
    res.status(500).json({ success: false, message: 'Lỗi server khi lưu vé' });
  }
});

// Xác thực mã PIN: Nếu đã dùng 1 ngày và đăng xuất -> tự động đổi sang mã PIN mới khi đăng nhập lại
app.post('/api/passes/verify', async (req: Request, res: Response) => {
  try {
    const { passId } = req.body || {};
    if (!passId) {
      return res.status(400).json({ success: false, message: 'Vui lòng nhập mã PIN.' });
    }

    const cleanId = String(passId).trim().toUpperCase();
    if (pendingReleaseTimers.has(cleanId)) {
      clearTimeout(pendingReleaseTimers.get(cleanId)!);
      pendingReleaseTimers.delete(cleanId);
    }

    const pool = await getDbPool();
    const rawCheck = await pool
      .request()
      .input('PassID', sql.VarChar(20), cleanId)
      .query(`
        SELECT PassID, Amount, DeviceLimit, Status, ActivationDate, UserIP, PackageType, ParticipantCount, ISNULL(UsedDevices, 0) AS UsedDevices
        FROM PassHistory
        WHERE PassID = @PassID
      `);

    const targetPass = rawCheck.recordset[0];
    if (!targetPass) {
      return res.status(400).json({ success: false, message: 'Mã PIN không tồn tại trong hệ thống SQL!' });
    }

    const rawStatus = String(targetPass.Status || '').trim().toUpperCase();
    const reachedOneDay = isPassOlderThanOneDay(targetPass.ActivationDate);

    if (rawStatus === 'REVOKED') {
      return res.status(400).json({ success: false, message: 'Mã PIN này đã bị Admin khóa hoặc thu hồi!' });
    }

    // Sau khi đăng nhập 1 ngày rồi đăng xuất -> khi đăng nhập lại tự động đổi sang PIN mới
    if (rawStatus === 'MUST_CHANGE' || (rawStatus !== 'UNUSED' && reachedOneDay)) {
      const userIp = req.ip || req.socket.remoteAddress || '127.0.0.1';
      const newPin = await rotateExpiredPinAfterLogout(targetPass, userIp);
      const activateNew = await passDao.verifyAndActivatePass(newPin);

      if (!activateNew.valid) {
        return res.status(400).json({ success: false, message: activateNew.message });
      }

      activePinHeartbeats.delete(cleanId);
      touchPinHeartbeat(newPin, 1);
      io.emit('PASS_UPDATED', { passId: newPin });

      return res.json({
        success: true,
        pinChanged: true,
        oldPin: cleanId,
        newPin,
        message: `Mã PIN ${cleanId} đã dùng đủ 1 ngày và đăng xuất. Hệ thống đã tự động đổi sang mã PIN mới: ${newPin}`,
        data: activateNew,
      });
    }

    const result = await passDao.verifyAndActivatePass(cleanId);
    if (!result.valid) {
      return res.status(400).json({ success: false, message: result.message });
    }

    touchPinHeartbeat(cleanId, 1);
    io.emit('PASS_UPDATED', { passId: cleanId });
    return res.json({ success: true, pinChanged: false, data: result });
  } catch (error) {
    return res.status(500).json({ success: false, message: 'Lỗi server xác thực PIN' });
  }
});

app.post('/api/passes/keepalive', async (req: Request, res: Response) => {
  try {
    const { passId } = req.body || {};
    if (!passId) return res.json({ valid: false });

    const cleanId = String(passId).trim().toUpperCase();
    if (pendingReleaseTimers.has(cleanId)) {
      clearTimeout(pendingReleaseTimers.get(cleanId)!);
      pendingReleaseTimers.delete(cleanId);
    }

    const pool = await getDbPool();
    const check = await pool
      .request()
      .input('PassID', sql.VarChar(20), cleanId)
      .query(`
        SELECT PassID, Status, DeviceLimit, ISNULL(UsedDevices, 0) AS UsedDevices, ActivationDate
        FROM PassHistory
        WHERE PassID = @PassID
      `);

    const currentPass = check.recordset[0];
    if (!currentPass) {
      activePinHeartbeats.delete(cleanId);
      return res.json({ valid: false });
    }

    const statusUpper = String(currentPass.Status || '').trim().toUpperCase();
    const reachedOneDay = isPassOlderThanOneDay(currentPass.ActivationDate);

    if (
      statusUpper === 'REVOKED' ||
      statusUpper === 'EXPIRED' ||
      statusUpper === 'MUST_CHANGE' ||
      reachedOneDay
    ) {
      activePinHeartbeats.delete(cleanId);
      if (reachedOneDay && statusUpper !== 'REVOKED') {
        await setPassStatusSQL(cleanId, 'MUST_CHANGE', 0);
        io.emit('PASS_UPDATED', { passId: cleanId });
      }
      return res.json({
        valid: false,
        requireNewPin: statusUpper === 'MUST_CHANGE' || reachedOneDay,
      });
    }

    if (statusUpper === 'INACTIVE' && Number(currentPass.UsedDevices) < Number(currentPass.DeviceLimit)) {
      await passDao.verifyAndActivatePass(cleanId);
      touchPinHeartbeat(cleanId, 1);
      return res.json({ valid: true, status: 'ACTIVE' });
    }

    touchPinHeartbeat(cleanId, 0);
    return res.json({ valid: true, status: currentPass.Status });
  } catch (error) {
    return res.status(500).json({ valid: false });
  }
});

app.post('/api/passes/release', async (req: Request, res: Response) => {
  try {
    const { passId, immediate } = req.body || {};
    if (!passId) return res.json({ success: false });

    const cleanId = String(passId).trim().toUpperCase();
    touchPinHeartbeat(cleanId, -1);

    const pool = await getDbPool();
    const check = await pool
      .request()
      .input('PassID', sql.VarChar(20), cleanId)
      .query(`SELECT Status, ActivationDate FROM PassHistory WHERE PassID = @PassID`);
    const targetPass = check.recordset[0];
    const reachedOneDay = targetPass ? isPassOlderThanOneDay(targetPass.ActivationDate) : false;
    const isRevoked = String(targetPass?.Status || '').trim().toUpperCase() === 'REVOKED';

    if (immediate) {
      if (pendingReleaseTimers.has(cleanId)) {
        clearTimeout(pendingReleaseTimers.get(cleanId)!);
        pendingReleaseTimers.delete(cleanId);
      }
      await passDao.releaseDevice(cleanId);
      if (reachedOneDay && !isRevoked) {
        await setPassStatusSQL(cleanId, 'MUST_CHANGE', 0);
      }
      io.emit('PASS_UPDATED', { passId: cleanId });
      return res.json({
        success: true,
        requireNewPin: reachedOneDay && !isRevoked,
      });
    }

    if (pendingReleaseTimers.has(cleanId)) {
      clearTimeout(pendingReleaseTimers.get(cleanId)!);
    }

    const timer = setTimeout(async () => {
      pendingReleaseTimers.delete(cleanId);
      try {
        await passDao.releaseDevice(cleanId);
        if (reachedOneDay && !isRevoked) {
          await setPassStatusSQL(cleanId, 'MUST_CHANGE', 0);
        }
        io.emit('PASS_UPDATED', { passId: cleanId });
      } catch (_err) {}
    }, 2000);

    pendingReleaseTimers.set(cleanId, timer);
    return res.json({ success: true, requireNewPin: reachedOneDay && !isRevoked });
  } catch (error) {
    return res.status(500).json({ success: false });
  }
});

app.put('/api/passes/:id/revoke', async (req: Request, res: Response) => {
  try {
    const cleanId = (req.params.id as string).trim().toUpperCase();
    activePinHeartbeats.delete(cleanId);
    await passDao.revokePass(cleanId);
    io.emit('PASS_UPDATED', { passId: cleanId });
    res.json({ success: true, message: 'Đã khóa mã vé trong SQL' });
  } catch (error) {
    res.status(500).json({ success: false, message: 'Lỗi khi khóa mã vé' });
  }
});

// ==========================================
// CÁC API THỐNG KÊ (UC-08, UC-09, UC-10, UC-11)
// ==========================================

app.post('/api/analytics/event', async (req: Request, res: Response) => {
  const { eventType, exhibitId, langCode } = req.body || {};
  try {
    const pool = await getDbPool();
    await pool
      .request()
      .input('EventType', sql.VarChar(50), eventType)
      .input('ExhibitID', sql.VarChar(50), exhibitId || null)
      .input('LangCode', sql.VarChar(10), (langCode || 'vi').toLowerCase())
      .query(`
        INSERT INTO AnalyticsEvents (EventType, ExhibitID, LangCode, CreatedAt)
        VALUES (@EventType, @ExhibitID, @LangCode, GETDATE())
      `);

    if (eventType === 'PLAY_START' && exhibitId) {
      await pool
        .request()
        .input('ExhibitID', sql.VarChar(50), exhibitId)
        .query(`UPDATE Exhibits SET ListenCount = ISNULL(ListenCount, 0) + 1 WHERE ExhibitID = @ExhibitID`);

      await pool
        .request()
        .query(`UPDATE SystemAnalytics SET TotalListens = ISNULL(TotalListens, 0) + 1 WHERE ID = 1`);
    }

    res.json({ success: true });
  } catch (err) {
    console.error('Lỗi ghi sự kiện thống kê SQL:', err);
    res.status(500).json({ success: false, message: 'Lỗi ghi nhận thống kê vào SQL' });
  }
});

app.get('/api/analytics/reports', async (req: Request, res: Response) => {
  const period = (req.query.period as string) || 'all';
  let dateCondition = '';

  if (period === 'day') {
    dateCondition = 'AND CreatedAt >= DATEADD(DAY, -1, GETDATE())';
  } else if (period === 'week') {
    dateCondition = 'AND CreatedAt >= DATEADD(DAY, -7, GETDATE())';
  } else if (period === 'month') {
    dateCondition = 'AND CreatedAt >= DATEADD(DAY, -30, GETDATE())';
  }

  try {
    const pool = await getDbPool();

    const langResult = await pool.request().query(`
      SELECT LOWER(LangCode) AS langCode, COUNT(*) AS count
      FROM AnalyticsEvents
      WHERE EventType IN ('LANGUAGE_CHANGE', 'PLAY_START')
        AND LangCode IS NOT NULL ${dateCondition}
      GROUP BY LOWER(LangCode)
      ORDER BY count DESC
    `);

    const mostListenedResult = await pool.request().query(`
      SELECT
        ev.ExhibitID AS exhibitId,
        ISNULL(ex.ExhibitName, N'Hiện vật #' + ev.ExhibitID) AS exhibitName,
        ISNULL(ex.ZoneCode, 1) AS zoneCode,
        COUNT(*) AS playCount
      FROM AnalyticsEvents ev
      LEFT JOIN Exhibits ex ON ev.ExhibitID = ex.ExhibitID
      WHERE ev.EventType = 'PLAY_START'
        AND ev.ExhibitID IS NOT NULL ${dateCondition}
      GROUP BY ev.ExhibitID, ex.ExhibitName, ex.ZoneCode
      ORDER BY playCount DESC
    `);

    const mostReplayedResult = await pool.request().query(`
      SELECT
        ev.ExhibitID AS exhibitId,
        ISNULL(ex.ExhibitName, N'Hiện vật #' + ev.ExhibitID) AS exhibitName,
        ISNULL(ex.ZoneCode, 1) AS zoneCode,
        SUM(CASE WHEN ev.EventType = 'REPLAY_EVENT' THEN 1 ELSE 0 END) AS replayCount,
        SUM(CASE WHEN ev.EventType = 'SEEK_BACKWARD' THEN 1 ELSE 0 END) AS seekBackwardCount,
        COUNT(*) AS totalReplays
      FROM AnalyticsEvents ev
      LEFT JOIN Exhibits ex ON ev.ExhibitID = ex.ExhibitID
      WHERE ev.EventType IN ('REPLAY_EVENT', 'SEEK_BACKWARD')
        AND ev.ExhibitID IS NOT NULL ${dateCondition}
      GROUP BY ev.ExhibitID, ex.ExhibitName, ex.ZoneCode
      ORDER BY totalReplays DESC
    `);

    res.json({
      success: true,
      languages: langResult.recordset,
      mostListened: mostListenedResult.recordset,
      mostReplayed: mostReplayedResult.recordset,
    });
  } catch (err) {
    console.error('Lỗi truy vấn báo cáo thống kê SQL:', err);
    res.status(500).json({ success: false, message: 'Không tải được dữ liệu thống kê từ SQL Server' });
  }
});

app.get('/api/analytics/summary', async (_req: Request, res: Response) => {
  try {
    const pool = await getDbPool();

    const sysResult = await pool
      .request()
      .query(`SELECT LiveGuestCount, TotalListens FROM SystemAnalytics WHERE ID = 1`);
    const sysData = sysResult.recordset[0] || { LiveGuestCount: 0, TotalListens: 0 };

    const onlineResult = await pool.request().query(`
      SELECT ISNULL(SUM(UsedDevices), 0) AS TotalOnline
      FROM PassHistory
      WHERE Status IN ('Active', 'ACTIVE')
      AND ActivationDate IS NOT NULL
      AND GETDATE() <= DATEADD(hour, 24, ActivationDate)
    `);
    const totalOnline = onlineResult.recordset[0]?.TotalOnline ?? 0;

    res.json({
      success: true,
      liveGuestCount: sysData.LiveGuestCount,
      totalListens: sysData.TotalListens,
      totalOnline: totalOnline,
    });
  } catch (error) {
    console.error('Lỗi lấy thống kê SQL:', error);
    res.status(500).json({ success: false });
  }
});

async function checkAndInitSQL() {
  try {
    const pool = await getDbPool();
    console.log('✅ Đã kết nối SQL Server (MuseumDB) thành công!');

    await pool.request().query(`
      IF COL_LENGTH('Exhibits', 'ListenCount') IS NULL
      BEGIN
        ALTER TABLE Exhibits ADD ListenCount INT DEFAULT 0 WITH VALUES;
      END

      IF NOT EXISTS (SELECT * FROM sysobjects WHERE name='SystemAnalytics' AND xtype='U')
      BEGIN
        CREATE TABLE SystemAnalytics (
          ID INT PRIMARY KEY DEFAULT 1,
          LiveGuestCount INT DEFAULT 0,
          TotalListens INT DEFAULT 0
        );
        INSERT INTO SystemAnalytics (ID, LiveGuestCount, TotalListens) VALUES (1, 0, 0);
      END

      IF NOT EXISTS (SELECT * FROM sys.tables WHERE name = 'AnalyticsEvents')
      BEGIN
        CREATE TABLE AnalyticsEvents (
            EventID INT IDENTITY(1,1) PRIMARY KEY,
            EventType VARCHAR(50) NOT NULL,
            ExhibitID VARCHAR(50) NULL,
            LangCode VARCHAR(10) NULL,
            CreatedAt DATETIME DEFAULT GETDATE()
        );
      END

      IF EXISTS (SELECT * FROM sys.tables WHERE name = 'PassHistory')
      BEGIN
        UPDATE PassHistory
        SET UsedDevices = 0,
            Status = CASE
              WHEN UPPER(ISNULL(Status, '')) = 'REVOKED' THEN 'REVOKED'
              WHEN ActivationDate IS NOT NULL AND DATEDIFF(SECOND, ActivationDate, GETDATE()) >= 86400 THEN 'MUST_CHANGE'
              WHEN UPPER(ISNULL(Status, '')) = 'MUST_CHANGE' THEN 'MUST_CHANGE'
              WHEN UPPER(ISNULL(Status, '')) = 'ACTIVE' THEN 'INACTIVE'
              ELSE Status
            END
        WHERE ISNULL(UsedDevices, 0) > 0 OR UPPER(ISNULL(Status, '')) = 'ACTIVE';
      END

      UPDATE SystemAnalytics SET LiveGuestCount = 0 WHERE ID = 1;
    `);
    console.log('✅ Đã đồng bộ cấu trúc bảng SQL và dọn sạch phiên treo thành công!');
  } catch (err: any) {
    console.error('❌ LỖI KẾT NỐI SQL SERVER:', err.message);
  }
}

server.listen(PORT, () => {
  console.log(`🚀 Server đang chạy tại: http://localhost:${PORT}`);
  void checkAndInitSQL();
});