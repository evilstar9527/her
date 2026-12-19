// Input is an in-memory JPEG of one WeChat window. Return only recognized
// controls and the fixed smoke-test body match, never other conversation text.
import Foundation
import Vision
var bytes=FileHandle.standardInput.readDataToEndOfFile()
struct Target: Decodable {let to:String;let body:String?;let viewOnly:Bool?;let direct:Bool?;let contacts:[String]?;let names:[String]?}
var target:Target?
if CommandLine.arguments[1]=="--private" {
    guard let index=bytes.firstIndex(of:10) else {exit(1)}
    target=try JSONDecoder().decode(Target.self,from:bytes.prefix(upTo:index))
    bytes=Data(bytes.dropFirst(index+1))
}
let request=VNRecognizeTextRequest()
request.recognitionLevel = .accurate
request.recognitionLanguages=["zh-Hans","en-US"]
request.usesLanguageCorrection=false
try VNImageRequestHandler(data:bytes,options:[:]).perform([request])
let allowed=(target?.viewOnly == true || target?.direct == true ? ["通讯录","发现","我","微信","发送失败"] : []) + ["选择","选择一个聊天","选择聊天","选择联系人","多选","最近聊天","文件传输助手","发送给","发送","取消","留在微信","已发送","已分享","返回应用","分享成功","完成"]
var output=[[String:Any]]()
var fragments=[(String,CGRect,Int)]()
let goal=target == nil ? CommandLine.arguments[1].lowercased() :
    (target?.viewOnly == true ? (target?.body ?? "").lowercased().replacingOccurrences(of:" ",with:"").replacingOccurrences(of:"：",with:":") : preview(target?.body ?? "", stripLabel:false))
// Vision inserts or drops spaces around CJK and fullwidth punctuation.
// Preserve case and all non-layout characters. A partial substring never authorizes send.
func preview(_ text:String, stripLabel:Bool=true)->String {
    var s=text
    for prefix in ["[文本]","【文本】"] where stripLabel && s.hasPrefix(prefix) {
        s=String(s.dropFirst(prefix.count));break
    }
    return s.replacingOccurrences(of:" ",with:"").replacingOccurrences(of:"：",with:":")
}
// The same chat can be suggested in the horizontal recent-forward strip
// and in the list. Only list rows identify a destination. Never collapse
// two list rows, and never use a suggestion to authorize a write.
let items=request.results ?? []
// Resolve only against the local directory and current search results.
// Return indices, never raw OCR text or unrelated contacts.
func phonetic(_ name:String)->String {
    let latin=name.applyingTransform(.toLatin,reverse:false) ?? name
    return latin.folding(options:[.caseInsensitive,.diacriticInsensitive],locale:Locale(identifier:"en_US_POSIX"))
        .replacingOccurrences(of:" ",with:"")
}
if let t=target, let contacts=t.contacts, !contacts.isEmpty {
    let key=phonetic(t.to)
    let ids=contacts.indices.filter{phonetic(contacts[$0])==key}
    if ids.count>1 {
        output.append(["label":"homonyms"])
    }else if let id=ids.first, contacts[id] != t.to, key.count>=4 {
        let matches=items.compactMap{item -> VNRecognizedTextObservation? in
            guard item.boundingBox.midY<0.89, let hit=item.topCandidates(1).first,
                  hit.confidence>=0.9, phonetic(hit.string)==key else{return nil}
            return item
        }
        if matches.count==1, let hit=matches.first, hit.topCandidates(1).first?.string==contacts[id] {
            output.append(["label":"knownSound","index":id,"x":Int(hit.boundingBox.midX*1000),
                           "y":Int((1-hit.boundingBox.midY)*1000),"confidence":1])
        }else if !matches.isEmpty {output.append(["label":"homonyms"])}
    }
}
// Owner-confirmed names only. Do not equate pinyin or substrings with
// a verified title. The search box itself is never a contact row.
func matchesName(_ text:String,_ t:Target)->Bool {
    if text==t.to {return true}
    return (t.names ?? []).contains { name in
        if name==text {return true}
        guard name.allSatisfy({$0.isASCII && $0.isLetter}) else{return false}
        return name.lowercased()==text.replacingOccurrences(of:" ",with:"").lowercased()
    }
}
let headings=items.filter { $0.topCandidates(1).first?.string=="最近转发" }
let picker=items.contains { $0.topCandidates(1).first?.string=="选择一个聊天" }
func shortcut(_ box:CGRect)->Bool {
    guard picker, headings.count==1, box.midY<headings[0].boundingBox.midY else{return false}
    let peers=items.filter { other in
        let b=other.boundingBox
        return abs(b.midY-box.midY)<min(b.height,box.height)*0.5 &&
            (b.maxX<box.minX || b.minX>box.maxX)
    }
    // A timestamp next to a normal row isn't a horizontal suggestions strip.
    return peers.count>=2
}
// WeChat can centre a long label on two lines under a shortcut. Keep
// this separate from a single exact match: only navigation may use it.
if let name=target?.to, picker, target?.viewOnly != true, name.count>=3 {
    let labels=items.compactMap { item -> (String,CGRect)? in
        guard let hit=item.topCandidates(1).first, hit.confidence>=0.9 else{return nil}
        return (hit.string,item.boundingBox)
    }
    for (prefix,top) in labels where !prefix.isEmpty && prefix != name && name.hasPrefix(prefix) {
        for (suffix,bottom) in labels where prefix+suffix==name {
            let h=max(top.height,bottom.height)
            let gap=top.minY-bottom.maxY
            guard h>0, min(top.height,bottom.height)>h*0.65,
                  abs(top.midX-bottom.midX)<h*0.55, gap >= -0.15*h, gap<h*0.55 else{continue}
            output.append(["label":"wrapped","x":Int(top.midX*1000),
                           "y":Int((1-top.midY)*1000),"confidence":0.9])
        }
    }
}
// Recheck uncertain line breaks against the same image. Only accept
// a unique, aligned reread of the entire fragment, never a fuzzy match.
func verifiedLine(_ part:String, _ box:CGRect)->Bool {
    let line=VNRecognizeTextRequest()
    line.recognitionLanguages=request.recognitionLanguages
    line.usesLanguageCorrection=false
    line.regionOfInterest=box.insetBy(dx:-0.025,dy:-box.height*0.25)
        .intersection(CGRect(x:0,y:0,width:1,height:1))
    try? VNImageRequestHandler(data:bytes,options:[:]).perform([line])
    let roi=line.regionOfInterest
    guard let hits=line.results, hits.count==1, let c=hits[0].topCandidates(1).first,
          c.confidence>=0.5,
          box.contains(CGPoint(x:roi.minX + roi.width * hits[0].boundingBox.midX,
                               y:roi.minY + roi.height * hits[0].boundingBox.midY)) else{return false}
    return preview(c.string)==part
}
for (index,observation) in items.enumerated() {
    guard let candidate=observation.topCandidates(1).first else{continue}
    let text=candidate.string.replacingOccurrences(of:" ",with:"").replacingOccurrences(of:"：",with:":")
    let cleaned=text.trimmingCharacters(in:CharacterSet(charactersIn:":"))
    let part=cleaned.lowercased().replacingOccurrences(of:"[文本]",with:"").replacingOccurrences(of:"【文本】",with:"")
    let sending=target != nil && target?.viewOnly != true
    let fragment=sending ? preview(candidate.string) : part
    if fragment.count>=2 && goal.contains(fragment) && (target == nil || fragment != goal) &&
        (target == nil || candidate.confidence >= (sending ? 0.9 : 0.8) ||
         (candidate.confidence>=0.5 && fragment.count>=4 &&
          verifiedLine(fragment,observation.boundingBox))) {
        fragments.append((fragment,observation.boundingBox,index))
    }
    if target?.viewOnly == true && !goal.isEmpty && part==goal && candidate.confidence>=0.5 {
        let box=observation.boundingBox
        output.append(["label":"body","x":Int(box.midX*1000),"y":Int((1-box.midY)*1000),"confidence":candidate.confidence])
        continue
    }
    var label=cleaned
    if let t=target, t.direct==true, candidate.confidence>=0.9,
       candidate.string.hasPrefix(t.to), observation.boundingBox.midY>0.845,
       String(candidate.string.dropFirst(t.to.count)).range(of:"^[(（][0-9]+[)）]$",options:.regularExpression) != nil {
        label="recipient"
    } else if let t=target, matchesName(candidate.string,t) && (candidate.confidence>=0.9 || (t.direct==true && candidate.confidence>=0.5 && verifiedLine(preview(candidate.string),observation.boundingBox))) {
        label="recipient"
    } else if let t=target, let body=t.body, t.viewOnly != true, !body.isEmpty,
        (candidate.confidence>=0.9 || (t.direct==true && candidate.confidence>=0.5 &&
          preview(candidate.string,stripLabel:false)==goal && verifiedLine(goal,observation.boundingBox))) && (candidate.string==body ||
        (body.unicodeScalars.contains(where:{$0.properties.isIdeographic}) && preview(candidate.string)==goal)) {
        label="body"
    } else if !allowed.contains(label){continue}
    let b=observation.boundingBox
    var row:[String:Any]=["label":label,"x":Int(b.midX*1000),"y":Int((1-b.midY)*1000),"confidence":candidate.confidence]
    if label=="body" {row["right"]=Int(b.maxX*1000)}
    if (label=="recipient" || label=="文件传输助手") && shortcut(b) {row["shortcut"]=true}
    output.append(row)
}
for (i,fragment) in fragments.enumerated() where goal.hasPrefix(fragment.0) {
    var key=fragment.0
    var rect=fragment.1
    var last=fragment.2
    for extra in fragments.dropFirst(i+1) {
        guard extra.2==last+1 && goal.hasPrefix(key+extra.0) && ((abs(rect.midY-extra.1.midY)<0.018 && extra.1.minX>=rect.maxX-0.01) || (rect.midY>extra.1.midY && rect.midY-extra.1.midY<0.065)) else {break}
        last=extra.2
        key+=extra.0
        rect=rect.union(extra.1)
    }
    if key==goal {output.append(["label":"body","x":Int(rect.midX*1000),"right":Int(rect.maxX*1000),"y":Int((1-rect.midY)*1000),"confidence":1])}
}
// A Chinese-language pass can read a short Latin remark as another word.
// Re-read Latin names independently. Merge observations by rectangle, not
// by text: two separate rows with the same name must remain ambiguous.
if let t=target, t.direct==true || t.viewOnly==true {
    let names=(t.names ?? [t.to]).filter{$0.count>=2 && $0.allSatisfy{$0.isASCII && $0.isLetter}}
    if !names.isEmpty {
        let latin=VNRecognizeTextRequest()
        latin.recognitionLanguages=["en-US"]
        latin.usesLanguageCorrection=false
        try? VNImageRequestHandler(data:bytes,options:[:]).perform([latin])
        for item in latin.results ?? [] {
            guard let c=item.topCandidates(1).first, c.confidence>=0.9,
                  names.contains(where:{$0.lowercased()==c.string.replacingOccurrences(of:" ",with:"").lowercased()})
                  else{continue}
            let box=item.boundingBox
            let observed=output.contains { row in
                guard row["label"] as? String=="recipient", let x=row["x"] as? Int, let y=row["y"] as? Int else{return false}
                return box.insetBy(dx:-0.003,dy:-0.003).contains(CGPoint(x:Double(x)/1000,y:1-Double(y)/1000))
            }
            if !observed {
                output.append(["label":"recipient","x":Int(box.midX*1000),"y":Int((1-box.midY)*1000),"confidence":c.confidence])
            }
        }
    }
}
// When the body is visible but the full-window pass missed the title,
// re-read the header locally. This pass cannot select a contact or send.
if let t=target, t.viewOnly==true, !t.to.isEmpty,
   output.contains(where:{$0["label"] as? String=="body"}),
   !output.contains(where:{["recipient","文件传输助手","通讯录","发现","选择一个聊天","发送给","发送","取消"].contains($0["label"] as? String ?? "")}) {
    let header=VNRecognizeTextRequest()
    header.recognitionLanguages=request.recognitionLanguages
    header.usesLanguageCorrection=false
    header.regionOfInterest=CGRect(x:0,y:0.86,width:1,height:0.14)
    try? VNImageRequestHandler(data:bytes,options:[:]).perform([header])
    let matches=(header.results ?? []).compactMap{$0.topCandidates(1).first}.filter{matchesName($0.string,t) && $0.confidence>=0.9}
    if matches.count==1 {
        output.append(["label":"title","confidence":matches[0].confidence])
    }
}
// Align the search proposal to actual glyphs on the toolbar. The boundary
// comes from the title, so resizing or status-bar insets don't shift taps.
if target?.direct==true, output.contains(where:{$0["label"] as? String=="通讯录"}),
   let title=items.first(where:{$0.boundingBox.midY>0.85 && $0.topCandidates(1).first?.string.hasPrefix("微信")==true}),
   let src=CGImageSourceCreateWithData(bytes as CFData,nil), let img=CGImageSourceCreateImageAtIndex(src,0,nil){
    let w=img.width,h=img.height, mid=Int((1-title.boundingBox.midY)*Double(h))
    var gray=[UInt8](repeating:0,count:w*h)
    gray.withUnsafeMutableBytes{ ptr in
        if let ctx=CGContext(data:ptr.baseAddress,width:w,height:h,bitsPerComponent:8,bytesPerRow:w,space:CGColorSpaceCreateDeviceGray(),bitmapInfo:0){
            ctx.draw(img,in:CGRect(x:0,y:0,width:w,height:h))
        }
    }
    let radius=Int(title.boundingBox.height*Double(h)*0.95)
    let ys=max(0,mid-radius)...min(h-1,mid+radius)
    var spans=[Range<Int>](), start:Int?
    for x in (w*2/3)..<w {
        let ink=ys.contains{abs(Int(gray[$0*w+x])-Int(gray[mid*w+w*2/3]))>80}
        if ink && start==nil {start=x}
        if !ink,let left=start {
            if x-left>w/36 && x-left<w/9 {spans.append(left..<x)}
            start=nil
        }
    }
    if spans.count==2 {
        output.append(["label":"searchIcon","x":(spans[0].lowerBound+spans[0].upperBound)*500/w,"y":mid*1000/h,"confidence":1])
    }
}
FileHandle.standardOutput.write(try JSONSerialization.data(withJSONObject:output))
