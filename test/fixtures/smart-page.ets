// Isolated acceptance app. Only the pixels distinguish the target from its peers.
// The resulting page, counters and submitted text are independently queryable.
@Entry
@Component
struct Index {
  @State page: string = 'home'
  @State taps: number = 0
  @State longs: number = 0
  @State drags: number = 0
  @State text: string = ''
  @State submitted: string = ''
  @State count: number = 0
  @State switched: boolean = false
  @State target: number = 0
  @State choice: string = 'none'
  private items: number[] = Array.from<number, number>({ length: 30 }, (_: number, i: number) => i)

  private open(page: string): void {
    this.target = page === 'list' ? 8 + Math.floor(Math.random() * 3) : Math.floor(Math.random() * 8)
    this.choice = 'none'
    this.page = page
  }

  @Builder
  shape(i: number) {
    Row()
      .width(56).height(56)
      .backgroundColor(i === this.target || i % 3 === 1 ? '#FF7300' : '#087FC6')
      .borderRadius(i === this.target || i % 3 === 0 ? 28 : 3)
      .onClick(() => {
        this.choice = i === this.target ? 'orange circle' : 'other shape'
        this.page = 'detail'
      })
  }

  @Builder
  home() {
    Text(`taps:${this.taps}`).id('TapBox').fontSize(24).height(52).width('90%')
      .backgroundColor('#E1EFFA').onClick(() => { this.taps++ })
    Text(`longs:${this.longs}`).id('LongBox').height(52).width('90%').backgroundColor('#DDF8E9')
      .gesture(LongPressGesture({ repeat: false }).onAction(() => { this.longs++ }))
    Row() {
      Text('A').id('DragFrom').width('20%').textAlign(TextAlign.Center)
      Text(`drags:${this.drags}`).id('DragBox').width('60%').textAlign(TextAlign.Center)
      Text('B').id('DragTo').width('20%').textAlign(TextAlign.Center)
    }
      .height(56).width('90%').backgroundColor('#FBEEE2')
      .gesture(GestureGroup(GestureMode.Sequence,
        LongPressGesture({ repeat: false }),
        PanGesture({ direction: PanDirection.Horizontal, distance: 30 }).onActionEnd(() => { this.drags++ })))
    TextInput({ placeholder: 'Enter test value', text: this.text }).id('Field').width('90%')
      .onChange((value: string) => { this.text = value })
    Row({ space: 20 }) {
      Button('Submit').id('Submit').enabled(this.text.length > 0).onClick(() => {
        this.submitted = this.text
        this.count++
      })
      Toggle({ type: ToggleType.Switch, isOn: this.switched }).id('Switch')
        .onChange((value: boolean) => { this.switched = value })
    }
    Text(`submitted:${this.count}:${this.submitted}`).id('Echo')
    Row({ space: 12 }) {
      Button('Icons').id('Icons').onClick(() => this.open('icons'))
      Button('List').id('List').onClick(() => this.open('list'))
    }
    Button('Test consent').id('Prompt').onClick(() => { this.page = 'consent' })
  }

  build() {
    Column({ space: 14 }) {
      Text(this.page).id('Page').fontSize(26).fontWeight(FontWeight.Bold)
      if (this.page === 'home') {
        this.home()
      } else if (this.page === 'icons') {
        Grid() {
          ForEach(this.items.slice(0, 8), (i: number) => {
            GridItem() { this.shape(i) }
          }, (i: number) => String(i))
        }.columnsTemplate('1fr 1fr 1fr 1fr').rowsTemplate('1fr 1fr').height(210).width('92%')
      } else if (this.page === 'list') {
        List({ space: 8 }) {
          ForEach(this.items, (i: number) => {
            ListItem() {
              Row() { this.shape(i) }
                .width('100%').height(84).justifyContent(FlexAlign.Center)
            }.backgroundColor('#F3F6F9')
          }, (i: number) => String(i))
        }.id('Rows').height(540).width('92%')
      } else if (this.page === 'consent') {
        // No OS permission is requested by this fixture.
        Text('Test only').fontSize(18)
        Text('Allow camera access?')
        Button('Allow once').onClick(() => { this.choice = 'once'; this.page = 'detail' })
        Button('Always allow').onClick(() => { this.choice = 'always'; this.page = 'detail' })
        Button('Deny').onClick(() => { this.choice = 'denied'; this.page = 'detail' })
      } else {
        Text(`selected:${this.choice}`).id('Choice').fontSize(24)
      }
      if (this.page !== 'home') {
        Button('Home').id('Return').onClick(() => { this.page = 'home' })
      }
    }
    .padding({ top: 40 }).height('100%').width('100%')
    .backgroundColor('#FFFFFF').foregroundColor('#182534')
  }
}
