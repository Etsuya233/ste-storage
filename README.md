# STE Storage 0.1.1

SillyTavern 和 TauriTavern 的聊天保存与恢复插件，供配套版本的 STE Phone 和 STE Memory 使用。

## 0.1.1 更新

修复 TauriTavern 无法确认当前账号时的本机备份问题。首次启用时请等「聊天保存与恢复」中的标识保存提示消失后再关页。网页版继续使用已有备份库。面板单独显示文件核验结果和备份读取问题。

更新只需升级 STE Storage，刷新网页或重启客户端即可。

## 安装

1. 在扩展管理中选择安装扩展，粘贴 `https://github.com/Etsuya233/ste-storage.git`，使用默认分支。
2. 确认 STE Storage 已启用，刷新页面或重启客户端。打开魔法棒菜单，找到「聊天保存与恢复」即可确认加载成功。
3. 搭配支持 STE Storage API v1 的 Phone 和 Memory 使用。旧版插件不会自动接入共享保存。

换设备前建议先强制同步并等待核验。异常关页后，请在同一设备、站点和账号下打开原聊天，查看差异后再确认恢复。清除站点数据会删除本机备份。

[源码与使用说明](https://github.com/Etsuya233/ste-storage/tree/main) · [反馈问题](https://github.com/Etsuya233/ste-storage/issues)

[对应源码](https://github.com/Etsuya233/ste-storage/tree/2c1aca0)
