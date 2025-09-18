import { RoadtripComponent } from './roadtrip.component';
import { TestBed, async, ComponentFixture } from '@angular/core/testing';

let fixture: ComponentFixture<RoadtripComponent>;

describe('Roadtrip component', () => {
    beforeEach(() => {
        TestBed.configureTestingModule({ declarations: [RoadtripComponent] });
        fixture = TestBed.createComponent(RoadtripComponent);
        fixture.detectChanges();
    });

    it('should display a title', async(() => {
        const titleText = fixture.nativeElement.querySelector('h1').textContent;
        expect(titleText).toEqual('European Roadtrips');
    }));
});
