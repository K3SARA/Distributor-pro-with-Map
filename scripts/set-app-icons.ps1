Add-Type -AssemblyName System.Drawing

# Regenerates the Android launcher icons and splash screens from the Wasthra Ceylon emblem.
$sourcePath = Join-Path $PSScriptRoot "..\public\wasthra-emblem.png"
if (-not (Test-Path $sourcePath)) {
    Write-Error "Source icon not found at $sourcePath"
    exit 1
}

$srcImg = [System.Drawing.Image]::FromFile((Resolve-Path $sourcePath))
$resRoot = Join-Path $PSScriptRoot "..\android\app\src\main\res"

function New-Canvas([int]$w, [int]$h, $background) {
    $bmp = New-Object System.Drawing.Bitmap($w, $h)
    $g = [System.Drawing.Graphics]::FromImage($bmp)
    $g.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
    $g.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::HighQuality
    $g.PixelOffsetMode = [System.Drawing.Drawing2D.PixelOffsetMode]::HighQuality
    $g.Clear($background)
    return @($bmp, $g)
}

# Draws the emblem centred, scaled to `fraction` of the shorter side, keeping its aspect ratio.
function Add-Emblem($g, [int]$w, [int]$h, [double]$fraction) {
    $box = [Math]::Min($w, $h) * $fraction
    $scale = [Math]::Min($box / $srcImg.Width, $box / $srcImg.Height)
    $dw = [int]($srcImg.Width * $scale); $dh = [int]($srcImg.Height * $scale)
    $g.DrawImage($srcImg, [int](($w - $dw) / 2), [int](($h - $dh) / 2), $dw, $dh)
}

function Save-Png($bmp, [string]$path) {
    $bmp.Save($path, [System.Drawing.Imaging.ImageFormat]::Png)
}

# Dark green of the emblem's own background, so the art blends into the fill.
$green = [System.Drawing.ColorTranslator]::FromHtml("#011D06")
$clear = [System.Drawing.Color]::Transparent

# Legacy launcher icons (48dp) and adaptive-icon foregrounds (108dp, art kept inside the 66dp safe zone).
$densities = @{ "mdpi" = 1.0; "hdpi" = 1.5; "xhdpi" = 2.0; "xxhdpi" = 3.0; "xxxhdpi" = 4.0 }
foreach ($d in $densities.GetEnumerator()) {
    $folder = Join-Path $resRoot "mipmap-$($d.Key)"

    $sz = [int](48 * $d.Value)
    $c = New-Canvas $sz $sz $green
    Add-Emblem $c[1] $sz $sz 1.0
    $c[1].Dispose()
    Save-Png $c[0] (Join-Path $folder "ic_launcher.png")
    Save-Png $c[0] (Join-Path $folder "ic_launcher_round.png")
    $c[0].Dispose()

    $fg = [int](108 * $d.Value)
    $c = New-Canvas $fg $fg $clear
    Add-Emblem $c[1] $fg $fg 0.72
    $c[1].Dispose()
    Save-Png $c[0] (Join-Path $folder "ic_launcher_foreground.png")
    $c[0].Dispose()

    Write-Host "Generated mipmap-$($d.Key) icons ($sz px, foreground $fg px)"
}

# Splash screens: redraw every existing splash.png at its own size.
Get-ChildItem -Path $resRoot -Recurse -Filter "splash.png" | ForEach-Object {
    $old = [System.Drawing.Image]::FromFile($_.FullName)
    $w = $old.Width; $h = $old.Height
    $old.Dispose()
    $c = New-Canvas $w $h $green
    Add-Emblem $c[1] $w $h 0.4
    $c[1].Dispose()
    Save-Png $c[0] $_.FullName
    $c[0].Dispose()
    Write-Host "Generated $($_.Directory.Name)/splash.png ($w x $h)"
}

$srcImg.Dispose()
Write-Host "Android icons and splash screens now use the Wasthra Ceylon emblem."
