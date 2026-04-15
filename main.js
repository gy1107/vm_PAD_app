const { app, BrowserWindow, Menu, ipcMain } = require('electron');
const path = require('path');

function createWindow() {
  // 去掉默认应用菜单（File / Edit / View ...）
  Menu.setApplicationMenu(null);

  const win = new BrowserWindow({
    width: 1280,
    height: 800,
    fullscreen: true,
    autoHideMenuBar: true,
    show: false,
    webPreferences: {
      // 允许Node集成（简化迁移，生产环境建议禁用并启用contextIsolation）
      nodeIntegration: true,
      contextIsolation: false,
      // 如果需要使用预加载脚本，可启用并配置
      // preload: path.join(__dirname, 'preload.js')
    }
  });

  // 加载本地页面
  win.loadFile(path.join(__dirname, 'src/index.html'));
  win.setMenuBarVisibility(false);
  win.once('ready-to-show', () => {
    win.show();
  });

    // 打开开发者工具（可选）
 //win.webContents.openDevTools();
}

ipcMain.on('quit-app', () => app.quit());

app.whenReady().then(createWindow);

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') {
    app.quit();
  }
});

app.on('activate', () => {
  if (BrowserWindow.getAllWindows().length === 0) {
    createWindow();
  }
});