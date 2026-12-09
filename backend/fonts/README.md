# PDF 导出字体

`NotoSansSC-Regular.otf` 供 `POST /api/v1/export/pdf` 生成中文报告，随 `backend/Dockerfile` 进入后端镜像。

- 来源：[notofonts/noto-cjk](https://github.com/notofonts/noto-cjk) 的 `Sans/SubsetOTF/SC/NotoSansSC-Regular.otf`（Noto Sans SC Regular，Version 2.004），未做修改。
- 许可：SIL Open Font License 1.1，全文见同目录的 `OFL.txt`。
- SHA-256：`faa6c9df652116dde789d351359f3d7e5d2285a2b2a1f04a2d7244df706d5ea9`

`server.js` 注册该字体时沿用了此前 SimHei 的垂直度量，行高、基线和分页保持不变。更换字体文件时需要一并核对这组度量。
