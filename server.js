const express = require('express');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const sqlite3 = require('sqlite3').verbose();
const { v4: uuidv4 } = require('uuid');
const cors = require('cors');
const path = require('path');

const app = express();
const PORT = process.env.PORT || 3000;
const JWT_SECRET = process.env.JWT_SECRET || 'your-secret-key-change-in-production';

app.use(cors());
app.use(express.json());
app.use(express.static('public'));

// Initialize SQLite database
const db = new sqlite3.Database('./auth.db');

db.serialize(() => {
  db.run(`CREATE TABLE IF NOT EXISTS users (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    username TEXT UNIQUE NOT NULL,
    password TEXT NOT NULL,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP
  )`);

  db.run(`CREATE TABLE IF NOT EXISTS api_keys (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER NOT NULL,
    key TEXT UNIQUE NOT NULL,
    name TEXT,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    last_used DATETIME,
    is_active INTEGER DEFAULT 1,
    FOREIGN KEY (user_id) REFERENCES users(id)
  )`);
});

// Middleware to verify JWT
const authenticateToken = (req, res, next) => {
  const authHeader = req.headers['authorization'];
  const token = authHeader && authHeader.split(' ')[1];

  if (!token) {
    return res.status(401).json({ error: 'Access token required' });
  }

  jwt.verify(token, JWT_SECRET, (err, user) => {
    if (err) return res.status(403).json({ error: 'Invalid or expired token' });
    req.user = user;
    next();
  });
};

// Middleware to verify API key (for C++ clients)
const authenticateApiKey = (req, res, next) => {
  const apiKey = req.headers['x-api-key'];

  if (!apiKey) {
    return res.status(401).json({ error: 'API key required' });
  }

  db.get('SELECT * FROM api_keys WHERE key = ? AND is_active = 1', [apiKey], (err, row) => {
    if (err || !row) {
      return res.status(403).json({ error: 'Invalid or revoked API key' });
    }
    
    // Update last used
    db.run('UPDATE api_keys SET last_used = CURRENT_TIMESTAMP WHERE id = ?', [row.id]);
    req.apiKeyData = row;
    next();
  });
};

// Register
app.post('/api/auth/register', async (req, res) => {
  const { username, password } = req.body;

  if (!username || !password) {
    return res.status(400).json({ error: 'Username and password required' });
  }

  try {
    const hashedPassword = await bcrypt.hash(password, 10);
    
    db.run('INSERT INTO users (username, password) VALUES (?, ?)', 
      [username, hashedPassword], 
      function(err) {
        if (err) {
          if (err.message.includes('UNIQUE constraint failed')) {
            return res.status(400).json({ error: 'Username already exists' });
          }
          return res.status(500).json({ error: 'Database error' });
        }
        res.json({ message: 'User registered successfully', userId: this.lastID });
      }
    );
  } catch (error) {
    res.status(500).json({ error: 'Server error' });
  }
});

// Login
app.post('/api/auth/login', (req, res) => {
  const { username, password } = req.body;

  if (!username || !password) {
    return res.status(400).json({ error: 'Username and password required' });
  }

  db.get('SELECT * FROM users WHERE username = ?', [username], async (err, user) => {
    if (err || !user) {
      return res.status(400).json({ error: 'Invalid credentials' });
    }

    const validPassword = await bcrypt.compare(password, user.password);
    if (!validPassword) {
      return res.status(400).json({ error: 'Invalid credentials' });
    }

    const token = jwt.sign(
      { userId: user.id, username: user.username },
      JWT_SECRET,
      { expiresIn: '24h' }
    );

    res.json({ token, username: user.username });
  });
});

// Generate API Key (JWT auth)
app.post('/api/keys/generate', authenticateToken, (req, res) => {
  const { name } = req.body;
  const apiKey = 'ak_' + uuidv4().replace(/-/g, '');

  db.run('INSERT INTO api_keys (user_id, key, name) VALUES (?, ?, ?)',
    [req.user.userId, apiKey, name || null],
    function(err) {
      if (err) {
        return res.status(500).json({ error: 'Failed to generate API key' });
      }
      res.json({
        message: 'API key generated successfully',
        apiKey: apiKey,
        name: name || null,
        id: this.lastID
      });
    }
  );
});

// Generate API Key (web UI with credentials)
app.post('/api/keys/create', async (req, res) => {
  const { username, password, keyName, expiryDays } = req.body;

  if (!username || !password) {
    return res.status(400).json({ success: false, error: 'Username and password required' });
  }

  db.get('SELECT * FROM users WHERE username = ?', [username], async (err, user) => {
    if (err || !user) {
      return res.status(400).json({ success: false, error: 'Invalid credentials' });
    }

    const validPassword = await bcrypt.compare(password, user.password);
    if (!validPassword) {
      return res.status(400).json({ success: false, error: 'Invalid credentials' });
    }

    const apiKey = 'ak_' + uuidv4().replace(/-/g, '');

    db.run('INSERT INTO api_keys (user_id, key, name) VALUES (?, ?, ?)',
      [user.id, apiKey, keyName || null],
      function(err) {
        if (err) {
          return res.status(500).json({ success: false, error: 'Failed to generate API key' });
        }
        res.json({
          success: true,
          key: apiKey,
          name: keyName || null,
          id: this.lastID
        });
      }
    );
  });
});

// Get all API keys for user (JWT auth)
app.get('/api/keys', authenticateToken, (req, res) => {
  db.all('SELECT id, name, created_at, last_used, is_active FROM api_keys WHERE user_id = ?',
    [req.user.userId],
    (err, rows) => {
      if (err) {
        return res.status(500).json({ error: 'Database error' });
      }
      res.json({ keys: rows });
    }
  );
});

// List API keys with credentials (for web UI)
app.post('/api/keys/list', async (req, res) => {
  const { username, password } = req.body;

  if (!username || !password) {
    return res.status(400).json({ success: false, error: 'Username and password required' });
  }

  db.get('SELECT * FROM users WHERE username = ?', [username], async (err, user) => {
    if (err || !user) {
      return res.status(400).json({ success: false, error: 'Invalid credentials' });
    }

    const validPassword = await bcrypt.compare(password, user.password);
    if (!validPassword) {
      return res.status(400).json({ success: false, error: 'Invalid credentials' });
    }

    db.all('SELECT id, key as fullKey, name, created_at as created, last_used as lastUsed, is_active as active FROM api_keys WHERE user_id = ?',
      [user.id],
      (err, rows) => {
        if (err) {
          return res.status(500).json({ success: false, error: 'Database error' });
        }
        res.json({ success: true, keys: rows });
      }
    );
  });
});

// Revoke API key by ID (JWT auth)
app.delete('/api/keys/:id', authenticateToken, (req, res) => {
  const keyId = req.params.id;
  
  db.run('UPDATE api_keys SET is_active = 0 WHERE id = ? AND user_id = ?',
    [keyId, req.user.userId],
    function(err) {
      if (err || this.changes === 0) {
        return res.status(400).json({ error: 'API key not found or not owned by user' });
      }
      res.json({ message: 'API key revoked successfully' });
    }
  );
});

// Revoke API key by key value (for web UI)
app.post('/api/keys/revoke', async (req, res) => {
  const { username, password, key } = req.body;

  if (!username || !password || !key) {
    return res.status(400).json({ success: false, error: 'Username, password, and key required' });
  }

  db.get('SELECT * FROM users WHERE username = ?', [username], async (err, user) => {
    if (err || !user) {
      return res.status(400).json({ success: false, error: 'Invalid credentials' });
    }

    const validPassword = await bcrypt.compare(password, user.password);
    if (!validPassword) {
      return res.status(400).json({ success: false, error: 'Invalid credentials' });
    }

    db.run('UPDATE api_keys SET is_active = 0 WHERE key = ? AND user_id = ?',
      [key, user.id],
      function(err) {
        if (err || this.changes === 0) {
          return res.status(400).json({ success: false, error: 'API key not found or not owned by user' });
        }
        res.json({ success: true, message: 'API key revoked successfully' });
      }
    );
  });
});

// Protected route for C++ clients (example)
app.get('/api/data', authenticateApiKey, (req, res) => {
  res.json({ 
    message: 'Access granted via API key',
    data: { timestamp: new Date().toISOString(), userId: req.apiKeyData.user_id }
  });
});

// Health check
app.get('/api/health', (req, res) => {
  res.json({ status: 'ok', timestamp: new Date().toISOString() });
});

app.listen(PORT, () => {
  console.log(`Auth server running on http://localhost:${PORT}`);
  console.log(`Web interface: http://localhost:${PORT}/`);
});

module.exports = app;
