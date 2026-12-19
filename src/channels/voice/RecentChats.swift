// On-device bridge to macOS Vision. Collect title candidates only from
// conversation rows with a separate, right-aligned timestamp. Never return
// the preview line, avatars, image, timestamp or geometry.
import Foundation
import Vision
let request=VNRecognizeTextRequest()
request.recognitionLevel = .accurate
request.recognitionLanguages=["zh-Hans","en-US"]
request.usesLanguageCorrection=false
try VNImageRequestHandler(data:FileHandle.standardInput.readDataToEndOfFile(),options:[:]).perform([request])
struct Word {let name:String;let box:CGRect;let score:Float}
let words=(request.results ?? []).compactMap { o -> Word? in
    guard let c=o.topCandidates(1).first else{return nil}
    return Word(name:c.string.trimmingCharacters(in:.whitespaces),box:o.boundingBox,score:c.confidence)
}
let tabs=Set(words.filter{$0.box.midY<0.18}.map{$0.name})
var names=[String]()
if tabs.isSuperset(of:["通讯录","发现","我"]) {
    for t in words where t.box.minX>0.68 && t.box.midY>0.1 && t.box.midY<0.93 {
        let stamp=t.name.replacingOccurrences(of:" ",with:"")
        if stamp.range(of:"^([0-2]?[0-9][:：][0-5][0-9]|昨天|前天|星期[一二三四五六日天]|[0-9]{1,2}月[0-9]{1,2}日)$",options:.regularExpression)==nil {continue}
        let row=words.filter{w in w.box.minX>0.11 && w.box.minX<0.35 && w.box.maxX<t.box.minX && abs(w.box.midY-t.box.midY)<max(0.008,t.box.height*0.65) && w.score>=0.65 && w.box.height>=t.box.height*0.8}
        if row.count==1 && row[0].name.count<=20 {names.append(row[0].name)}
    }
}
FileHandle.standardOutput.write(try JSONEncoder().encode(names))
