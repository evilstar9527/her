package org.example.companion;

import android.view.accessibility.AccessibilityNodeInfo;

// Live capabilities are checked again after model inference. A model may
// narrow them to a navigation target, never grant itself a write.
final class LocalNavigation {
    static boolean eligible(AccessibilityNodeInfo node) {
        if(node==null || !node.isEnabled() || !node.isVisibleToUser() ||
           node.isCheckable() || node.isEditable() || PhoneActions.sensitive(node))return false;
        String role=String.valueOf(node.getClassName());
        if(role.matches(".*(Switch|Toggle|CheckBox|RadioButton|SeekBar).*"))return false;
        for(CharSequence value:new CharSequence[]{node.getText(),node.getContentDescription(),node.getHintText()})
            if(value!=null && (PhoneActions.BAD.matcher(value).find() ||
                value.toString().trim().matches("[+＋−]")))return false;
        return true;
    }
}
