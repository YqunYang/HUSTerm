import AppKit

let size = NSSize(width: 1024, height: 1024)
let image = NSImage(size: size)
image.lockFocus()

let canvas = NSRect(origin: .zero, size: size)
NSColor(calibratedRed: 0.055, green: 0.075, blue: 0.09, alpha: 1).setFill()
NSBezierPath(roundedRect: canvas.insetBy(dx: 30, dy: 30), xRadius: 210, yRadius: 210).fill()

let window = NSRect(x: 152, y: 184, width: 720, height: 656)
NSColor(calibratedRed: 0.94, green: 0.955, blue: 0.965, alpha: 1).setFill()
NSBezierPath(roundedRect: window, xRadius: 68, yRadius: 68).fill()

let terminal = NSRect(x: 190, y: 222, width: 644, height: 526)
NSColor(calibratedRed: 0.035, green: 0.05, blue: 0.06, alpha: 1).setFill()
NSBezierPath(roundedRect: terminal, xRadius: 28, yRadius: 28).fill()

let titleBar = NSRect(x: 190, y: 700, width: 644, height: 102)
NSColor(calibratedRed: 0.83, green: 0.86, blue: 0.88, alpha: 1).setFill()
NSBezierPath(roundedRect: titleBar, xRadius: 28, yRadius: 28).fill()
NSRect(x: 190, y: 700, width: 644, height: 51).fill()

for (index, color) in [NSColor.systemRed, NSColor.systemYellow, NSColor.systemGreen].enumerated() {
    color.setFill()
    NSBezierPath(ovalIn: NSRect(x: 236 + index * 56, y: 735, width: 28, height: 28)).fill()
}

NSColor(calibratedRed: 0.18, green: 0.72, blue: 0.96, alpha: 1).setStroke()
let prompt = NSBezierPath()
prompt.lineWidth = 30
prompt.lineCapStyle = .round
prompt.move(to: NSPoint(x: 275, y: 594))
prompt.line(to: NSPoint(x: 376, y: 516))
prompt.line(to: NSPoint(x: 275, y: 438))
prompt.stroke()

NSColor(calibratedRed: 0.25, green: 0.82, blue: 0.55, alpha: 1).setStroke()
let baseline = NSBezierPath()
baseline.lineWidth = 30
baseline.lineCapStyle = .round
baseline.move(to: NSPoint(x: 425, y: 438))
baseline.line(to: NSPoint(x: 594, y: 438))
baseline.stroke()

let link = NSBezierPath()
link.lineWidth = 18
link.move(to: NSPoint(x: 632, y: 582))
link.line(to: NSPoint(x: 724, y: 520))
link.line(to: NSPoint(x: 676, y: 354))
link.stroke()

for point in [NSPoint(x: 632, y: 582), NSPoint(x: 724, y: 520), NSPoint(x: 676, y: 354)] {
    NSColor(calibratedRed: 0.25, green: 0.82, blue: 0.55, alpha: 1).setFill()
    NSBezierPath(ovalIn: NSRect(x: point.x - 25, y: point.y - 25, width: 50, height: 50)).fill()
}

image.unlockFocus()

guard let tiff = image.tiffRepresentation,
      let bitmap = NSBitmapImageRep(data: tiff),
      let png = bitmap.representation(using: .png, properties: [:]) else {
    fatalError("Unable to render icon")
}

let output = URL(fileURLWithPath: CommandLine.arguments[1])
try png.write(to: output)
