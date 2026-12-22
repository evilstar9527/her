import AppKit
// Render synthetic test data only. Coordinates mirror the fixture layout.
let image=NSImage(size:NSSize(width:600,height:900))
image.lockFocus()
NSColor.white.setFill()
NSRect(x:0,y:0,width:600,height:900).fill()
for (i,label) in CommandLine.arguments.dropFirst().enumerated() {
    let y=900-180*i-144
    NSColor(white:0.93,alpha:1).setFill()
    NSRect(x:60,y:y,width:480,height:108).fill()
    (label as NSString).draw(at:NSPoint(x:100,y:y+30),withAttributes:[.font:NSFont.systemFont(ofSize:34),.foregroundColor:NSColor.black])
}
image.unlockFocus()
FileHandle.standardOutput.write(NSBitmapImageRep(data:image.tiffRepresentation!)!.representation(using:.jpeg,properties:[:])!)
