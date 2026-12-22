package org.example.companion;

import java.util.HashSet;
import java.util.Set;

// A route is selected from verified history by the planner. A live frame may
// occur only once per attempt, even after handing control back to the planner.
final class RouteMemory {
    private final Set<String> visited=new HashSet<>();
    boolean enter(String from,String to) {
        return !from.isEmpty() && !to.isEmpty() && visited.add(from) && !visited.contains(to);
    }
}
