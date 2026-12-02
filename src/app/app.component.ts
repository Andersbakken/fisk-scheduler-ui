import { Component, AfterViewInit, ViewChild, ViewContainerRef } from '@angular/core';
import { Router, NavigationEnd } from '@angular/router';
import { TabChangedService } from './tab-changed.service';
import { LiveModelService } from './live/live-model.service';

@Component({
    selector: 'app-root',
    templateUrl: './app.component.html',
    styleUrls: ['./app.component.css']
})
export class AppComponent {
    @ViewChild('fiskTabGroup') tabGroup;
    currentTab: number = undefined;
    currentName: string = undefined;
    navLinks = [
        { path: "/live", label: "Live" },
        { path: "/pie-chart", label: "Pie Chart" },
        { path: "/logs", label: "Logs" },
        { path: "/compilers", label: "Compilers" },
        { path: "/config", label: "Config" },
    ];

    // LiveModelService is injected here so it starts collecting history right away.
    // vcRef is public for ngx-color-picker's cpUseRootViewContainer, which puts
    // the picker at the root so form fields don't clip it.
    constructor(private tabChanged: TabChangedService, private router: Router, private live: LiveModelService,
                public vcRef: ViewContainerRef) {
        router.events.forEach((event) => {
            if (event instanceof NavigationEnd) {
                const url = event.urlAfterRedirects;
                for (let idx = 0; idx < this.navLinks.length; ++idx) {
                    if (this.navLinks[idx].path == url) {
                        this.currentTab = idx;
                        this.currentName = this.navLinks[idx].label;
                        this.tabChanged.notify(this.currentTab, this.currentName);
                        console.log("here?", this.currentTab, this.currentName);
                   }
                }
            }
        });
    }

    ngAfterViewInit() {
    }

    onTabChanged(event) {
        this.currentTab = event.index;
        this.currentName = event.tab.textLabel;
    }

    onAnimationDone() {
        this.tabChanged.notify(this.currentTab, this.currentName);
    }
}
