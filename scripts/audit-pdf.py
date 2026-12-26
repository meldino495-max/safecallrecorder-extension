"""Render the 1.4.80 audit snapshot with ReportLab and Microsoft YaHei."""
import json
from pathlib import Path
from reportlab.pdfgen.canvas import Canvas
from reportlab.pdfbase import pdfmetrics as fm
from reportlab.pdfbase.ttfonts import TTFont
from reportlab.lib.utils import simpleSplit

for key,suffix in [('R',''),('B','bd')]:
    fm.registerFont(TTFont(key,'C:/Windows/Fonts/msyh'+suffix+'.ttc'))
c=Canvas('public/security-audit.pdf',pagesize=(595,842),invariant=True)
c.setTitle('SafeCallRecorder 安全审核 · 2026.12.26')
c.setAuthor('SafeCallRecorder')
dark,body,green,rule='#182432','#47596d','#088668','#dbe2e8'
def t(x,y,s,size=15,color=body,b=False,align='left'):
    f='B' if b else 'R'
    c.setFont(f,size)
    c.setFillColor(color)
    w=fm.stringWidth(s,f,size)
    c.drawString(x-{'left':0,'center':w/2,'right':w}[align],1350-y,s)
def box(x,y,w,h,color,r=0):
    c.setFillColor(color)
    c.roundRect(x,1350-y-h,w,h,r,fill=1,stroke=0)
def line(y,x=56,w=842):
    box(x,y,w,1.4,rule)
def wrap(x,y,s,width=842,size=15.5,step=26,color=body):
    from reportlab.lib.textsplit import wordSplit
    for _,a in wordSplit(s,[width],'R',size):
        t(x,y,a,size,color)
        y+=step
    return y
def page(n,title):
    c.scale(595/955,842/1350)
    c.bookmarkPage(str(n))
    c.addOutlineEntry(title,str(n))
    box(56,64,15,15,'#20ab8d',5)
    t(81,79,'SafeCallRecorder    /    浏览器扩展',13.5,'#184f48',True)
    t(898,79,'2026.12.26       0%d / 03'%n,13,'#687a90',False,'right')
    line(98)
    t(56,157,title,31,dark,True)
def end(y,n,caption):
    line(y)
    t(56,y+33,'v1.4.80    ·    本地工作区审核',13,'#64748b')
    t(898,y+33,caption+' →',13,green,False,'right')
    c.linkRect('',str(n),(705,1350-y-46,900,1350-y),relative=1,thickness=0)
    c.showPage()
def note(y,title,s):
    box(56,y,842,108,'#8e98b5',12)
    box(61,y,837,108,'#f3f5f9',10)
    t(81,y+35,title,16,dark,True)
    assert wrap(81,y+65,s,790,15,24)<=y+114

page(1,'SafeCallRecorder 安全审核')
t(56,194,'Chrome 扩展    ·    v1.4.80    ·    Manifest V3    ·    基线 8af3eb1')
t(56,220,'审核本地源码、依赖清单与构建产物。以下数据来自本次修复后的检查结果。')
for i,(num,name,col) in enumerate([('115','锁文件包条目',dark),('0','npm 高危及严重',green),('0','已确认密钥泄露',green),('1','建议关注','#a75b06')]):
    x=161+i*211
    if i: box(x-105,258,1.5,69,rule)
    t(x,294,num,34,col,True,'center')
    t(x,320,name,14,body,False,'center')
t(56,385,'问题汇总',21,dark,True)
t(56,425,'已修复 4 组依赖问题，完成 4 项防御性改进。音频编码依赖的维护状态仍待确认。')
rows=[a.strip('|').split('|') for a in Path('SECURITY-AUDIT.md').read_text(encoding='utf-8-sig').splitlines() if a.startswith('|')][2:]
notes=['Vite 开发服务器存在远程代码执行风险。已从 8.3.4 升级到 8.4.6。','happy-dom 涉及模块处理、外部资源请求和 Cookie 范围问题。已升级至 21.0.4。','ws 自动应答可能造成内存耗尽。测试依赖已从 8.21.1 升级至 8.23.4。','Vitest 及模拟模块已升级至 4.1.12，修复模拟注册和路径校验问题。','面板统一校验消息来源，拒绝无效消息，降低误触发录音操作的风险。','连接、导入和上传失败时，控制台不再输出原始异常和录音会话标识。','关闭检出后持久保存 Git 凭据的选项，减少后续构建步骤接触凭据的机会。','补充私钥、证书、客户端配置及个人录音的 Git 忽略规则。未确认密钥泄露。','lamejs 和 use-strict 多年未发布新版。替换前需验证编码质量和兼容性。']
box(56,448,842,611,'#e9edf0',12)
for x,s in zip([65,113,158,237,421,493],['编号','类别','级别','位置','状态','结论']):
    t(x,480,s,14,'#384a5a',True)
for i,(id_,cat,sev,loc,state) in enumerate(rows):
    y=497+62*i
    box(57,y,840,62,'#f5f7f8' if i%2 else '#ffffff',10 if i==8 else 0)
    col=green if state=='已修复' else dark
    box(66,y+28,7,7,col,3.5)
    t(81,y+36,id_,13,col,True)
    t(113,y+36,cat,14,dark)
    t(158,y+36,sev,13,dark)
    loc=loc.replace('src/google-drive/','').replace('src/','').replace('.github/workflows/','').replace('、',' ').replace('，',' ')
    lines=simpleSplit(loc,'R',12,178)
    for j,a in enumerate(lines): t(237,y+36-10*(len(lines)-1)+20*j,a,12,dark)
    t(421,y+36,state,13.5,dark,True)
    assert wrap(493,y+25,notes[i],395,13.5,21,dark)<=y+68
note(1080,'数据保护与审核范围','检查覆盖当前项目文本和构建产物，未读取个人录音或浏览器资料。未确认密钥泄露，仍需单独核查历史提交与已发布的旧版本。')
end(1210,2,'查看验证详情')

def section(y,title,s):
    t(56,y,title,17,dark,True)
    y=wrap(56,y+32,s)
    line(y-4)
    return y+38
page(2,'验证详情')
y=206
for title,s in [
('供应链复核','项目采用 TypeScript、原生 DOM 和 esbuild，使用 npm 管理依赖。首次 npm audit 报告 5 个受影响包，含 1 个严重、2 个高危及 2 个中危。更新后复查为 0。告警均来自测试工具链，未见项目脚本公开开发服务器。'),
('本次修复与回归验证','经批准将 happy-dom 从 20.14.5 升至 21.0.4。剪辑、本地媒体预取和波形测试使用该环境。Vitest、Vite 和 ws 同步更新。56 个测试文件中的 297 项测试全部通过，类型检查、构建及 Git 差异检查均通过。'),
('窗口与消息来源','面板、后台及离屏页面共用 isTrustedExtensionSender 校验发送方。面板额外拒绝非对象消息。未确认存在外部可达入口，仍需结合真实浏览器检查各项消息授权。'),
('设置与凭据','扫描源码、配置、测试、文档和 dist 中的常见令牌、私钥头、带密码网址及 Webhook。内置 OAuth 密钥为空，客户端 ID 和扩展公钥为公开标识。未发现已跟踪的环境变量文件。若确认真实密钥曾外泄，须先在服务平台作废并重新生成。'),
('日志与发布流程','Google Drive 连接、导入和上传失败日志仅保留操作阶段、模式或触发类型。发布工作流使用固定提交的 Action，检出后不再持久保存 Git 凭据。建议将构建和发布拆分，缩小写权限范围。'),
('回归与数据保留','本次安全修复在本地工作区验证。未使用真实账号测试登录、录音、备份恢复和上传，也未验证跨平台安装。建议在隔离浏览器配置中完成上述回归后再发布。')]:
    y=section(y,title,s)
end(y,3,'查看依赖与范围')
page(3,'依赖与审核范围')
t(56,194,'下列版本取自修复后的 package-lock.json。8 个直接依赖中仅 lamejs 用于生产。')
lock=json.loads(Path('package-lock.json').read_text())['packages']
for i,k in enumerate(['lamejs','esbuild','@types/chrome','@types/node','fake-indexeddb','happy-dom','typescript','vitest']):
    x=56+i%2*437
    y=239+i//2*42
    t(x,y,k,14,green)
    t(x+402,y,lock['node_modules/'+k]['version'],14,dark,False,'right')
    line(y+15,x,405)
t(56,439,'审核锁文件',21,dark,True)
y=wrap(56,479,'锁文件由 113 个包条目更新至 115 个，含可选平台包。所有条目都有完整性摘要，未见废弃标记。开发和测试工具不会全部随扩展分发。完整清单见项目中的 security-dependencies.csv。')
y=wrap(56,y+6,'@vitest/mocker 4.1.12   ·   vite 8.4.6   ·   ws 8.23.4   ·   postcss 8.5.35   ·   rolldown 1.6.0   ·   picomatch 4.0.7   ·   lightningcss 1.33.0   ·   use-strict 1.0.1')
y=section(y+32,'音频编码依赖维护计划','lamejs 1.2.1 和 use-strict 1.0.1 分别发布于 2021 年和 2015 年，是否停止维护待确认。当前构建会修改编码器，建议先比较编码质量、文件大小和浏览器兼容性，再决定是否替换。')
y=section(y,'公告交叉核对','对 8 个直接依赖及关键间接依赖检索安全公告，并使用 npm audit 核对依赖树。Vite 8.3 分支的修复起点为 8.3.7，ws 为 8.23.0。happy-dom 20.14.6 仍受两条高危公告影响。点击下方名称可查看公告。')
for i,(k,code) in enumerate(zip(['Vite','happy-dom 模块','外部资源','Cookie','ws','Vitest 模拟','路径校验'],['p4f5-76q4-ffq7','834v-8h66-3h79','c8p4-j97h-3vg8','5fpq-26gf-qwcr','37g9-w4hg-h9qr','qxg6-89mg-rqv8','xp26-3454-mjgp'])):
    x=[56,139,320,455,560,635,790][i]
    t(x,y,k,14,green)
    c.linkURL('https://github.com/advisories/GHSA-'+code,(x,1344-y,x+fm.stringWidth(k,'R',14),1368-y),relative=1)
note(y+36,'审核边界','未逐行审查全部 83 个源码文件。ZIP 导入、DOM 渲染、下载路径、重定向、备份凭据保护及扩展权限仍待确认。本报告不涵盖个人账号、历史提交或其他项目。')
end(y+170,1,'返回问题汇总')
c.save()
