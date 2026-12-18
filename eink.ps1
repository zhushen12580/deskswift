# 像素层"现代墨水屏"滤镜 —— 概念验证(静态快照，非实时覆盖)。
# 截指定进程主窗 → 灰度 → 提对比 → 16级灰阶量化 → 暖纸白↔墨黑双色调。
# 用本机自带 .NET System.Drawing，零依赖。真·实时鼠标穿透覆盖窗是另一个 GPU 工程。
param(
  [string]$Proc = "Weixin",
  [string]$Out  = "D:\PRODUCT\PRODUCT\deskswift\eink.png",
  [int]$Levels  = 16,
  [double]$Contrast = 1.3
)
Add-Type -AssemblyName System.Drawing
Add-Type @"
using System;
using System.Runtime.InteropServices;
public class Px {
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h);
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr h, out RECT r);
  [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr h);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr h, int n);
  [StructLayout(LayoutKind.Sequential)] public struct RECT { public int Left, Top, Right, Bottom; }
  // 墨水屏滤镜：BGRA 缓冲原地处理
  public static void Eink(byte[] b, int levels, double contrast,
                          int pr,int pg,int pb, int ir,int ig,int ib){
    for(int i=0;i+3<b.Length;i+=4){
      double lum = 0.114*b[i] + 0.587*b[i+1] + 0.299*b[i+2];     // 灰度(BGR)
      double c = (lum-128)*contrast + 128;                        // 提对比
      if(c<0)c=0; else if(c>255)c=255;
      double q = Math.Round(c/255.0*(levels-1))/(levels-1);       // 量化到 levels 级
      b[i]   = (byte)(ib + q*(pb-ib));                            // 纸↔墨 双色调
      b[i+1] = (byte)(ig + q*(pg-ig));
      b[i+2] = (byte)(ir + q*(pr-ir));
    }
  }
  public static double AvgSat(byte[] b){                          // 平均饱和度，验证去色
    double s=0; long n=0;
    for(int i=0;i+3<b.Length;i+=4){
      int mx=Math.Max(b[i],Math.Max(b[i+1],b[i+2]));
      int mn=Math.Min(b[i],Math.Min(b[i+1],b[i+2]));
      s+=(mx-mn); n++;
    }
    return n>0 ? s/n : 0;
  }
}
"@

$h = (Get-Process $Proc -ErrorAction SilentlyContinue | Where-Object { $_.MainWindowHandle -ne 0 } | Select-Object -First 1).MainWindowHandle
if (-not $h) { "未找到 $Proc 的主窗口"; exit 1 }
if ([Px]::IsIconic($h)) { [Px]::ShowWindow($h, 9) | Out-Null }   # SW_RESTORE
[Px]::SetForegroundWindow($h) | Out-Null
Start-Sleep -Milliseconds 500

$r = New-Object Px+RECT
[Px]::GetWindowRect($h, [ref]$r) | Out-Null
$w = $r.Right - $r.Left; $ht = $r.Bottom - $r.Top
if ($w -le 0 -or $ht -le 0) { "窗口尺寸异常"; exit 1 }

$bmp = New-Object System.Drawing.Bitmap $w, $ht
$g = [System.Drawing.Graphics]::FromImage($bmp)
$g.CopyFromScreen($r.Left, $r.Top, 0, 0, (New-Object System.Drawing.Size $w, $ht))
$g.Dispose()

$rect = New-Object System.Drawing.Rectangle 0, 0, $w, $ht
$fmt  = [System.Drawing.Imaging.PixelFormat]::Format32bppArgb
$data = $bmp.LockBits($rect, [System.Drawing.Imaging.ImageLockMode]::ReadWrite, $fmt)
$len  = $data.Stride * $ht
$buf  = New-Object byte[] $len
[System.Runtime.InteropServices.Marshal]::Copy($data.Scan0, $buf, 0, $len)

$before = [Px]::AvgSat($buf)
# 暖纸白 #ECE9E0 ↔ 墨黑 #262622
[Px]::Eink($buf, $Levels, $Contrast, 236,233,224, 38,38,34)
$after = [Px]::AvgSat($buf)

[System.Runtime.InteropServices.Marshal]::Copy($buf, 0, $data.Scan0, $len)
$bmp.UnlockBits($data)
$bmp.Save($Out, [System.Drawing.Imaging.ImageFormat]::Png)
$bmp.Dispose()

"窗口: ${w}x${ht}  灰阶: $Levels 级"
"平均彩色饱和度: 处理前 {0:N1} → 处理后 {1:N1}" -f $before, $after
"已保存: $Out"
